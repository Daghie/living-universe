"use strict";

const copy = value => JSON.parse(JSON.stringify(value));
// #275, confirmed 18 Oct 2026: one collection per faction, four world-wide. Both limits
// include the empty outward flight; ordinary freight and factory slots stay as-is.
const MAX_ACTIVE_TRIPS = 4;
const PLAN_INTERVAL_MS = 60_000;
const CARGO_PURPOSE = "living_manufacturer_research";

function packResearchCargo({ datacores, materials, available, volume, capacityM3 }) {
  let left = Number(capacityM3);
  if (!(left > 0)) return null;
  const totals = new Map();
  for (const core of datacores) {
    const size = Number(volume(core.typeID));
    if (!(size > 0) || available(core.typeID) < core.quantity || core.quantity * size > left + 1e-9) return null;
    totals.set(core.typeID, core.quantity); left -= core.quantity * size;
  }
  // One complete wanted attempt first, then every other waiting datacore,
  // decryptors, and the remaining approved research lanes, in stable ID order.
  const ordered = materials.slice().sort((a, b) => Number(b.lane === "datacore") - Number(a.lane === "datacore") ||
    Number(b.lane === "decryptor") - Number(a.lane === "decryptor") || a.typeID - b.typeID);
  for (const material of ordered) {
    const size = Number(volume(material.typeID));
    if (!(size > 0)) continue;
    const held = totals.get(material.typeID) || 0;
    const quantity = Math.min(Math.max(0, Math.floor(available(material.typeID)) - held), Math.floor((left + 1e-9) / size));
    if (quantity > 0) { totals.set(material.typeID, held + quantity); left -= quantity * size; }
  }
  const items = [...totals].sort((a, b) => a[0] - b[0]).map(([typeID, quantity]) => ({ typeID, quantity }));
  return { items, volumeM3: Number(capacityM3) - left };
}

function createResearchCollection(d) {
  let source = null, active = new Map(), nextPlanAtMs = 0;
  const travelFences = new Set();
  function rebuild() {
    const state = d.state();
    if (state === source) return;
    source = state; active = new Map(); travelFences.clear(); nextPlanAtMs = 0;
    for (const flight of Object.values(state?.flights || {})) if (flight.manufacturerTrip) {
      active.set(flight.flightID, flight);
      projectTravel(flight);
    }
  }
  // Project travel only where the journey owner already changes/rebuilds it.
  // The economy copies this display receipt during its normal identity sync.
  function projectTravel(flight) {
    const trip = flight.manufacturerTrip;
    const actor = d.actor(trip?.actorID || flight.lastManufacturerTrip?.actorID);
    if (!actor) return;
    const travelling = trip && !["planned", "lost"].includes(trip.status);
    const previous = actor.manufacturerResearchTravel;
    if (travelling) {
      const startedAtMs = Number(trip.departedAtMs) || 0;
      if (previous?.id === trip.id && previous.startedAtMs === startedAtMs) return;
      actor.manufacturerResearchTravel = { id: trip.id, startedAtMs };
    } else {
      if (!previous) return;
      delete actor.manufacturerResearchTravel;
    }
    d.markActor(actor);
  }
  function mark(flight) { projectTravel(flight); d.mark(flight); }
  function fence(flight, nowMs) {
    travelFences.delete(flight.manufacturerTrip.id);
    mark(flight);
    if (!d.checkpoint(nowMs)) return false;
    travelFences.add(flight.manufacturerTrip.id);
    return true;
  }
  function cargo(flight, actor) {
    const row = flight?.manufacturerTrip;
    if (!row || row.actorID !== actor?.actorID || !row.cargoToken) return [];
    const op = d.pool().getOperation(row.corporationID, row.cargoToken);
    return op?.status === "in-transit" ? op.items.map(item => ({ ...item, singleton: false,
      flagID: 5, cargoPurpose: CARGO_PURPOSE, researchTransferToken: row.cargoToken })) : [];
  }
  function manifest(row, actor) {
    const profile = d.capacity(actor);
    if (!profile || !(profile.capacityM3 > 0)) return null;
    return packResearchCargo({ datacores: row.datacores, materials: d.materials(row.factionID), volume: d.volume,
      available: typeID => require("../exoticMaterials/datacoreSalePile").billAvailable(d.pool(), row.factionID, typeID, row.sourceStationID), // b22 C3 3b: a trip never loads the sale pile
      capacityM3: Math.max(0, profile.capacityM3 - (Number(profile.usedM3) || 0)) });
  }
  function finish(flight, status, nowMs) {
    const row = flight.manufacturerTrip;
    flight.lastManufacturerTrip = { ...copy(row), status, endedAtMs: nowMs };
    delete flight.manufacturerTrip;
    mark(flight);
    if (!d.checkpoint(nowMs)) { flight.manufacturerTrip = row; mark(flight); return false; }
    active.delete(flight.flightID); travelFences.delete(row.id);
    d.onTrip?.(flight.lastManufacturerTrip);
    return true;
  }
  function lose(actor, loss, nowMs) {
    rebuild();
    const flight = d.flight(actor.flightID), row = flight?.manufacturerTrip;
    if (!row || row.actorID !== actor.actorID || row.issueToken !== String(loss.lostIssueToken || loss.issueToken)) return true;
    // Provisional #275: normal wreck survival owns recovered loot. The faction
    // transfer records all cargo as lost; none is delivered or refunded remotely.
    if (row.cargoToken) {
      const op = d.pool().getOperation(row.corporationID, row.cargoToken);
      if (op?.status === "in-transit") {
        const result = d.pool().settleTransfer({ corporationID: row.corporationID, token: row.cargoToken,
          actorID: row.actorID, delivered: false, nowMs });
        if (!result.success) return false;
      }
    }
    row.status = "lost"; row.lossID = String(loss.lossID || loss.id); row.lostAtMs = nowMs;
    travelFences.delete(row.id);
    d.clearCargo(flight, row); mark(flight);
    return d.checkpoint(nowMs);
  }
  function advance(flight, nowMs) {
    const row = flight.manufacturerTrip, actor = d.actor(row.actorID);
    if (!actor) { row.lastError = "MANUFACTURER_IDENTITY_MISSING"; mark(flight); return; }
    const journey = flight.missionJourney;
    if (row.status === "lost") {
      if (!journey) finish(flight, "lost", nowMs);
      return;
    }
    if (row.status === "planned") {
      if (!fence(flight, nowMs)) return;
      if (journey?.ownerID === row.id) {
        row.status = "outbound"; row.departedAtMs ||= nowMs; fence(flight, nowMs); return;
      }
      const result = d.journeys.assign(flight.flightID, { ownerID: row.id, kind: "manufacturer_research",
        actorIDs: [row.actorID], destination: { systemID: row.sourceSystemID, anchorID: row.sourceStationID } }, nowMs);
      if (!result.success) { row.lastError = result.errorMsg; finish(flight, "unavailable", nowMs); return; }
      row.status = "outbound"; row.departedAtMs = nowMs; travelFences.delete(row.id); fence(flight, nowMs); return;
    }
    if (row.status === "outbound" && journey?.ownerID === row.id && journey.status === "arrived") {
      const packed = manifest(row, actor);
      if (!packed) {
        row.status = "empty_return"; row.lastError = "WANTED_ATTEMPT_NO_LONGER_AVAILABLE";
        travelFences.delete(row.id);   // PUB6: the new status needs its own durable fence before the return order
      } else {
        row.items = packed.items; row.volumeM3 = packed.volumeM3;
        row.cargoToken = `${row.id}:cargo`; row.status = "loading";
      }
    }
    if (row.status === "loading") {
      if (!journey || journey.ownerID !== row.id || journey.status !== "arrived" ||
          Number(flight.currentSystemID) !== row.sourceSystemID || journey.destination.anchorID !== row.sourceStationID) return;
      // A refused population write leaves stock free for other factory work.
      // Until the debit receipt exists, recompute the frozen packing on retry;
      // afterwards its manifest is immutable and always wins over projections.
      if (!d.pool().getOperation(row.corporationID, row.cargoToken)) {
        const packed = manifest(row, actor);
        if (!packed) {
          row.status = "empty_return"; delete row.items; delete row.volumeM3; delete row.cargoToken;
          row.lastError = "WANTED_ATTEMPT_NO_LONGER_AVAILABLE";
          if (!fence(flight, nowMs)) return;
          d.journeys.returnHome(flight.flightID, row.id, nowMs);
          return;
        }
        row.items = packed.items; row.volumeM3 = packed.volumeM3;
      }
      if (!fence(flight, nowMs)) return;
      const result = d.pool().transfer({ corporationID: row.corporationID, actorID: row.actorID, shipTypeID: actor.shipTypeID,
        stationID: row.sourceStationID, destinationStationID: row.destinationStationID,
        token: row.cargoToken, items: row.items, authority: "manufacturer-research-collection", nowMs });
      if (!result.success) { row.lastError = result.errorMsg; mark(flight); return; }
      if (!d.projectCargo(flight, row, cargo(flight, actor))) return;
      row.pickedUpAtMs ||= nowMs;
      if (!d.journeys.returnHome(flight.flightID, row.id, nowMs).success) return;
      row.status = "returning"; travelFences.delete(row.id); fence(flight, nowMs); return;
    }
    if (row.status === "empty_return" && journey?.ownerID === row.id && journey.status !== "returning") {
      // PUB6: fence once (a refused checkpoint retries next pass), then issue the order once; an unchanged state is
      // not re-checkpointed every pass while the journey has yet to consume its pending return.
      if (!travelFences.has(row.id) && !fence(flight, nowMs)) return;
      if (journey.pending?.returning === true) return;
      d.journeys.returnHome(flight.flightID, row.id, nowMs);
      return;
    }
    if (["returning", "empty_return"].includes(row.status) && !journey &&
        flight.lastMissionJourney?.ownerID === row.id && flight.lastMissionJourney.status === "returned") {
      if (row.status === "empty_return") { finish(flight, "empty", nowMs); return; }
      row.status = "delivering"; travelFences.delete(row.id);
    }
    if (row.status === "delivering") {
      if (!fence(flight, nowMs)) return;
      const op = d.pool().getOperation(row.corporationID, row.cargoToken);
      if (!op || !["in-transit", "delivered"].includes(op.status)) return;
      const result = d.pool().settleTransfer({ corporationID: row.corporationID, token: row.cargoToken,
        actorID: row.actorID, delivered: true, nowMs });
      if (!result.success || !d.clearCargo(flight, row)) return;
      actor.manufacturerLastCollectionAtMs = nowMs;
      row.deliveredAtMs ||= nowMs; d.markActor(actor);
      finish(flight, "delivered", nowMs); return;
    }
    if (!travelFences.has(row.id)) fence(flight, nowMs);
  }
  function tick(nowMs) {
    rebuild();
    for (const flight of [...active.values()]) {
      try { advance(flight, nowMs); } catch (error) {
        if (flight.manufacturerTrip) { flight.manufacturerTrip.lastError = error.message; mark(flight); }
        d.onError?.(error);
      }
    }
    if (nowMs < nextPlanAtMs || active.size >= MAX_ACTIVE_TRIPS) return;
    nextPlanAtMs = nowMs + PLAN_INTERVAL_MS;
    const busyFactions = new Set([...active.values()].map(flight => flight.manufacturerTrip.factionID));
    // Provisional #275: least recently served ready pilot, then stable actor ID.
    // A worker whose local cores already cover an attempt has no collection plan.
    const plans = d.plans().sort((a, b) => (Number(d.actor(a.actorID)?.manufacturerLastCollectionAtMs) || 0) -
      (Number(d.actor(b.actorID)?.manufacturerLastCollectionAtMs) || 0) || a.actorID.localeCompare(b.actorID));
    for (const plan of plans) {
      if (active.size >= MAX_ACTIVE_TRIPS) break;
      if (busyFactions.has(plan.factionID)) continue;
      const actor = d.actor(plan.actorID), flight = actor && d.flight(actor.flightID);
      if (!flight || !d.ready(actor, flight, plan, nowMs) || !manifest(plan, actor)) continue;
      actor.manufacturerCollectionSerial = (Number(actor.manufacturerCollectionSerial) || 0) + 1;
      const id = `manufacturer-research:v1:${d.state().createdAtMs}:${actor.actorID}:${actor.manufacturerCollectionSerial}`;
      flight.manufacturerTrip = { revision: 1, ...copy(plan), id, issueToken: actor.stockReservationID,
        status: "planned", startedAtMs: nowMs };
      active.set(flight.flightID, flight); busyFactions.add(plan.factionID); d.markActor(actor);
      advance(flight, nowMs);
    }
  }
  function blocked(flight) {
    rebuild();
    const row = flight?.manufacturerTrip;
    return Boolean(row && row.status !== "lost" && (!travelFences.has(row.id) ||
      ["planned", "loading", "delivering"].includes(row.status)));
  }
  return { tick, lose, cargo, blocked, rebuild,
    status: () => ({ active: active.size, limit: MAX_ACTIVE_TRIPS, nextPlanAtMs }) };
}

module.exports = { MAX_ACTIVE_TRIPS, PLAN_INTERVAL_MS, CARGO_PURPOSE, packResearchCargo, createResearchCollection };
