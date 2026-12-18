"use strict";

// LANE D (item 87) - op cargo custody for the emergency draft, BC2 (Opus r3
// REVIEW-87-r3, replaces design §5 A4 custody text).
//
// The drop happens when the hauler DOCKS at the rally station, never at issue
// time; while the flight is outbound/loading there is nothing to drop (state
// held, only the hold was cut). On docking:
//   - courier: the contract's wrap is moved into the MEMBER's hangar at the
//     rally station (ownerID member, HANGAR_FLAG); it is a raw contract item and
//     never the corp office. The existing deliver move works from anywhere
//     (couriers.js:218), so no pickup move is needed later.
//   - center haul (inbound): each carried line is transferred from its source
//     office to the RALLY corp office under key
//     opcargo:<opID>:<corpID>:<deliveryID>:<itemID>:drop. The RESULT itemID is
//     recorded, because a stack merge at the destination changes the itemID
//     (centerHauls.js:589-591). delivery.fromOfficeID is set to the rally office
//     in the same record save, so the existing unload and loss code read the
//     new place and the trip resumes from there.
//   - a rally station with no corp office: no drop; the hauler holds its trip
//     (state held, the reason is logged).
//
// op.cargoParks[characterID] = {
//   identity: opcargo:<opID>:<characterID>:<tripKey>,
//   tripKey, kind "courier"|"haul", corporationID?, contractID?, deliveryID?,
//   stationID (rally station), officeID?, itemKeys: [{ itemID, quantity }],
//   state: held | dropping | parked | resuming | delivered,
//   by, atMs, droppedAtMs?, resumedAtMs?, lostAtMs?, deliveredAtMs?, reason?,
// }
//
// The parking row is CHECKPOINTED durably before every move (BC2(vi)); a
// failed checkpoint (FLUSH_ERROR busy, F11) means no move, retry. A replay of
// a keyed move is a no-op. 73c loss while parked books the hull only: the
// parked goods/wrap are NOT destroyed and the trip is NOT settled lost
// (markLost checks op.cargoParks first - the A-side hook). The contract is
// never cancelled by the draft: custody moves only, ONE delivery under the
// trip's own key.
//
// Restart / op end / cancel: the caller re-reads the op row and calls resume();
// a resurrected trip continues from the rally under its own delivery code, and
// the op row is kept until every park is delivered or closed. A second op's
// emergency draft must not park goods already carried elsewhere: park() asks
// deps.parkedElsewhere first (BC3: the op claim on the flight is the other
// guard).

const PARK_STATES = Object.freeze(["held", "dropping", "parked", "resuming", "delivered"]);
const ACTIVE_STATES = new Set(["held", "dropping", "parked", "resuming"]);
// Which states keep the A-side delivery PAUSED (v4 guard): goods are still
// parked or about to be. "resuming" is NOT paused - D1 has handed the trip
// back and the jobs continue from their own saved stage; the guard must answer
// null or the job would pause for ever. "delivered" is over.
const PAUSING_STATES = new Set(["held", "dropping", "parked"]);
const KINDS = new Set(["courier", "haul"]);
const HANGAR_FLAG = 4;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function clone(value) {
  return value == null ? null : JSON.parse(JSON.stringify(value));
}

function parkIdentity(opID, characterID, tripKey) {
  return `opcargo:${opID}:${characterID}:${tripKey}`;
}

function dropKeyOf(opID, corporationID, trip, itemID) {
  const tail = trip.kind === "courier" ? toPositiveInt(trip.contractID, 0) : String(trip.deliveryID || "");
  return `opcargo:${opID}:${corporationID}:${tail}:${toPositiveInt(itemID, 0)}:drop`;
}

function normalizeItems(raw) {
  const items = [];
  const seen = new Set();
  for (const entry of Array.isArray(raw) ? raw : []) {
    const itemID = toPositiveInt(typeof entry === "object" ? entry && entry.itemID : entry, 0);
    if (!itemID || seen.has(itemID)) continue;
    seen.add(itemID);
    const quantity = toPositiveInt(typeof entry === "object" ? entry && entry.quantity : 0, 0);
    items.push(quantity > 0 ? { itemID, quantity } : { itemID });
  }
  return items;
}

function createOpCargo(deps = {}) {
  const officeFor = deps.officeFor;
  const checkpoint = deps.checkpoint;
  const dropCourier = typeof deps.dropCourier === "function" ? deps.dropCourier : null;
  const dropHaul = typeof deps.dropHaul === "function" ? deps.dropHaul : null;
  const writeDelivery = typeof deps.writeDelivery === "function" ? deps.writeDelivery : null;
  const resumeTrip = typeof deps.resumeTrip === "function" ? deps.resumeTrip : null;
  const sourceOfficeOf = typeof deps.sourceOfficeOf === "function" ? deps.sourceOfficeOf : () => 0;
  // The courier's plastic wrap id comes from its contract/record at drop time.
  const courierWrapOf = typeof deps.courierWrapOf === "function" ? deps.courierWrapOf : (park) => (park.itemKeys[0] && park.itemKeys[0].itemID);
  const parkedElsewhere = typeof deps.parkedElsewhere === "function" ? deps.parkedElsewhere : () => false;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  for (const [name, value] of Object.entries({ officeFor, checkpoint })) {
    if (typeof value !== "function") throw new TypeError(`createOpCargo requires ${name}`);
  }

  function parksOf(op) {
    return op && op.cargoParks && typeof op.cargoParks === "object" ? op.cargoParks : {};
  }

  function withPark(op, characterID, park) {
    return { ...op, cargoParks: { ...parksOf(op), [String(characterID)]: clone(park) } };
  }

  // BC2(vi): persist the row NOW; a refused save stops the move.
  function save(op, characterID, park) {
    const next = withPark(op, characterID, park);
    const saved = checkpoint(next, park);
    return { next, ok: Boolean(saved && saved.success === true), saved };
  }

  function parkOf(op, characterID) {
    return parksOf(op)[String(characterID)] || null;
  }

  function stateOf(op, characterID) {
    const park = parkOf(op, characterID);
    return park ? String(park.state || "") : null;
  }

  function isParked(op, characterID) {
    const state = stateOf(op, characterID);
    return state !== null && ACTIVE_STATES.has(state);
  }

  // ---- the parking row: recorded at issue, NO move while outbound -----------

  // trip: { tripKey, kind, contractID?/deliveryID?, stationID, items[] }
  function park(op, characterID, trip = {}) {
    const id = toPositiveInt(characterID, 0);
    const opID = String(op && op.opID || "");
    const tripKey = String(trip.tripKey || "");
    const kind = String(trip.kind || "");
    if (!opID || !id) return { success: false, errorMsg: "OP_CARGO_CONTEXT_INVALID" };
    if (!tripKey || !KINDS.has(kind)) return { success: false, errorMsg: "OP_CARGO_TRIP_INVALID" };
    if (parkedElsewhere(opID, id, tripKey)) return { success: false, errorMsg: "OP_CARGO_PARK_TAKEN" };
    const existing = parkOf(op, id);
    if (existing) {
      return existing.tripKey === tripKey
        ? { success: true, op, park: existing, duplicate: true }
        : { success: false, errorMsg: "OP_CARGO_PARK_TAKEN", park: existing };
    }
    const itemKeys = normalizeItems(trip.itemKeys || trip.items);
    const atMs = Number(trip.atMs) || now();
    const row = {
      identity: parkIdentity(opID, id, tripKey),
      tripKey,
      kind,
      // The corp the delivery lives under: after a restart the A-side trip
      // reader has no in-memory delivery->corp map, so the park row names it
      // (resumeTrip/writeDelivery fall back to this).
      ...(toPositiveInt(trip.corporationID, 0) ? { corporationID: toPositiveInt(trip.corporationID, 0) } : {}),
      ...(toPositiveInt(trip.contractID, 0) ? { contractID: toPositiveInt(trip.contractID, 0) } : {}),
      ...(trip.deliveryID !== undefined && trip.deliveryID !== null && String(trip.deliveryID) !== ""
        ? { deliveryID: String(trip.deliveryID) } : {}),
      stationID: toPositiveInt(trip.stationID, 0),
      ...(toPositiveInt(trip.officeID, 0) ? { officeID: toPositiveInt(trip.officeID, 0) } : {}),
      itemKeys: clone(itemKeys),
      state: "held",
      by: toPositiveInt(trip.by, id) || id,
      atMs,
    };
    if (!row.stationID) return { success: false, errorMsg: "OP_CARGO_STATION_REQUIRED" };
    if (!itemKeys.length && kind !== "courier") return { success: false, errorMsg: "OP_CARGO_ITEMS_REQUIRED" };
    return { success: true, op: withPark(op, id, row), park: row };
  }

  // ---- the drop: on docking at the rally station -----------------------------

  function dropNow(op, characterID, park, atMs) {
    const office = officeFor(park, { corporationID: op && op.corporationID, stationID: park.stationID });
    // BC2(v): no rally office, no drop; the hauler holds its trip.
    if (!office || !toPositiveInt(office.officeID, 0)) {
      const held = { ...park, state: "held", reason: "no-rally-office" };
      if (log) log.warn?.(`[PlayerCorpOpCargo] ${op && op.opID} hauler ${characterID}: no corp office at rally station ${park.stationID}; trip held`);
      return { success: false, errorMsg: "OP_CARGO_OFFICE_REQUIRED", op: withPark(op, characterID, held), park: held };
    }
    const dropping = { ...park, state: "dropping", officeID: toPositiveInt(office.officeID, 0) };
    const held = save(op, characterID, dropping);
    if (!held.ok) return { success: false, errorMsg: "OP_CARGO_CHECKPOINT_FAILED", op, park: dropping };
    let result = null;
    if (park.kind === "courier") {
      if (!dropCourier) return { success: false, errorMsg: "OP_CARGO_DROP_UNWIRED", op: held.next, park: dropping };
      const itemID = toPositiveInt(courierWrapOf(park), 0);
      if (!itemID) return { success: false, errorMsg: "OP_CARGO_ITEMS_REQUIRED", op: held.next, park: dropping };
      // BC2(iii): into the MEMBER's hangar at the rally station, never the office.
      result = dropCourier({
        opID: op && op.opID,
        corporationID: toPositiveInt(op && op.corporationID, 0),
        characterID,
        memberID: toPositiveInt(park.by, characterID) || characterID,
        contractID: toPositiveInt(park.contractID, 0),
        itemID,
        ownerID: toPositiveInt(park.by, characterID) || characterID,
        locationID: park.stationID,
        flagID: HANGAR_FLAG,
        key: dropKeyOf(op && op.opID, toPositiveInt(op && op.corporationID, 0), park, itemID),
      });
    } else {
      if (!dropHaul) return { success: false, errorMsg: "OP_CARGO_DROP_UNWIRED", op: held.next, park: dropping };
      const fromOfficeID = toPositiveInt(sourceOfficeOf(park), 0);
      const movedItems = [];
      for (const entry of dropping.itemKeys) {
        const moved = dropHaul({
          opID: op && op.opID,
          corporationID: toPositiveInt(op && op.corporationID, 0),
          characterID,
          deliveryID: String(park.deliveryID || ""),
          itemID: entry.itemID,
          quantity: entry.quantity,
          ownerID: toPositiveInt(op && op.corporationID, 0),
          fromOfficeID,
          locationID: toPositiveInt(office.officeID, 0),
          flagID: toPositiveInt(office.flagID, 0) || undefined,
          key: dropKeyOf(op && op.opID, toPositiveInt(op && op.corporationID, 0), park, entry.itemID),
        });
        if (!moved || moved.success !== true) {
          result = moved || { success: false, errorMsg: "OP_CARGO_DROP_REFUSED" };
          break;
        }
        // R4: a destination stack merge changes the itemID; record the RESULT.
        movedItems.push({
          itemID: toPositiveInt(moved.resultItemID, 0) || entry.itemID,
          ...(entry.quantity ? { quantity: entry.quantity } : {}),
        });
      }
      result = result || { success: true, items: movedItems };
      if (result.success === true && writeDelivery) {
        // BC2(ii): the delivery record reads the rally office from now on, in
        // the same record save as the moved line identities.
        const written = writeDelivery(park, {
          fromOfficeID: toPositiveInt(office.officeID, 0),
          stationID: park.stationID,
          items: movedItems,
          // v4 cargo-park guard contract: the delivery record carries the park
          // in the SAME record save, so its own code can pause and resume.
          cargoPark: {
            opID: op && op.opID,
            stationID: park.stationID,
            officeID: toPositiveInt(office.officeID, 0),
            parkedAtMs: Number(atMs) || now(),
          },
          key: park.identity,
        });
        if (written && written.success === false) result = written;
      }
    }
    if (result && result.ambiguous) {
      return { success: true, op: held.next, park: dropping, pending: true, errorMsg: result.errorMsg };
    }
    if (!result || result.success !== true) {
      return { success: false, errorMsg: String((result && result.errorMsg) || "OP_CARGO_DROP_REFUSED"), op: held.next, park: dropping };
    }
    const parked = {
      ...dropping,
      state: "parked",
      officeID: toPositiveInt(office.officeID, 0),
      droppedAtMs: Number(atMs) || now(),
      // R4: the drop's result identities are the parked goods from now on.
      ...(result.items ? { itemKeys: clone(result.items) } : {}),
    };
    const saved = save(held.next, characterID, parked);
    // The durable row is still the pre-move checkpoint: report that state, not
    // the unsaved one (a retry replays the keys).
    if (!saved.ok) return { success: false, errorMsg: "OP_CARGO_CHECKPOINT_FAILED", op: held.next, park: dropping };
    return { success: true, op: saved.next, park: parked };
  }

  // The hauler docked; the ops/flight layer calls this on arrival.
  function onDocked(opArg, characterID, docking = {}, atMs = now()) {
    const id = toPositiveInt(characterID, 0);
    const park = parkOf(opArg, id);
    if (!park) return { success: false, errorMsg: "OP_CARGO_UNKNOWN", op: opArg };
    if (park.state === "parked" || park.state === "resuming" || park.state === "delivered") {
      return { success: true, op: opArg, park, duplicate: true };
    }
    const dockedAt = toPositiveInt(docking.stationID, 0);
    if (dockedAt && toPositiveInt(park.stationID, 0) && dockedAt !== toPositiveInt(park.stationID, 0)) {
      return { success: true, op: opArg, park, ignored: true };
    }
    return dropNow(opArg, id, park, atMs);
  }

  // ---- resume: op end/cancel/restart ----------------------------------------

  // The trip continues from the rally under its own delivery code (courier's
  // deliver move works from anywhere; a center haul unloads from the rally
  // office). There is no pickup move under BC2.
  function resume(opArg, atMs = now()) {
    let op = opArg;
    const pending = [];
    const delivered = [];
    for (const characterID of Object.keys(parksOf(opArg))) {
      let park = parkOf(op, characterID);
      if (!park) continue;
      if (park.state === "delivered") { delivered.push(toPositiveInt(characterID, 0)); continue; }
      if (park.state === "dropping") {
        const retried = onDocked(op, characterID, {}, atMs);
        op = retried.op || op;
        park = retried.park || park;
        if (!retried.success || park.state === "dropping") {
          pending.push({ characterID: toPositiveInt(characterID, 0), state: park.state, errorMsg: retried.errorMsg || null });
          continue;
        }
      }
      if (!resumeTrip) {
        pending.push({ characterID: toPositiveInt(characterID, 0), state: park.state, errorMsg: "OP_CARGO_RESUME_UNWIRED" });
        continue;
      }
      const resumed = resumeTrip(clone(park), atMs);
      if (resumed && resumed.success === false) {
        pending.push({ characterID: toPositiveInt(characterID, 0), state: park.state, errorMsg: resumed.errorMsg || null });
        continue;
      }
      const live = { ...park, state: "resuming", resumedAtMs: Number(atMs) || now() };
      const saved = save(op, characterID, live);
      op = saved.ok ? saved.next : op;
      pending.push({ characterID: toPositiveInt(characterID, 0), state: "resuming", errorMsg: null });
    }
    return { success: true, op, pending, delivered, done: pending.length === 0 };
  }

  // The A-side delivery code (courier/haul) says the trip is over: close the
  // park. R6 (contract expired while parked) uses the same hook.
  function closed(opArg, characterID, options = {}) {
    const id = toPositiveInt(characterID, 0);
    const park = parkOf(opArg, id);
    if (!park) return { success: true, op: opArg, park: null, duplicate: true };
    if (park.state === "delivered") return { success: true, op: opArg, park, duplicate: true };
    const done = {
      ...park,
      state: "delivered",
      deliveredAtMs: Number(options.atMs) || now(),
      ...(options.reason ? { reason: String(options.reason) } : {}),
    };
    const saved = save(opArg, id, done);
    return saved.ok ? { success: true, op: saved.next, park: done }
      : { success: false, errorMsg: "OP_CARGO_CHECKPOINT_FAILED", op: opArg, park: done };
  }

  // A hull loss books the hull (73c); the parked goods stay and the trip stays
  // open. markLost checks isParked() first (BC2(iv)).
  function lost(opArg, characterID, atMs = now()) {
    const id = toPositiveInt(characterID, 0);
    const park = parkOf(opArg, id);
    if (!park) return { success: true, op: opArg, park: null, duplicate: true };
    const next = { ...park, lostAtMs: Number(atMs) || now() };
    const saved = save(opArg, id, next);
    return saved.ok ? { success: true, op: saved.next, park: next }
      : { success: false, errorMsg: "OP_CARGO_CHECKPOINT_FAILED", op: opArg, park };
  }

  function activeOf(op) {
    return Object.values(parksOf(op)).filter((park) => park && ACTIVE_STATES.has(park.state));
  }

  function summaryOf(op) {
    const parks = Object.values(parksOf(op)).filter(Boolean);
    const byState = {};
    for (const park of parks) byState[park.state] = (byState[park.state] || 0) + 1;
    return { total: parks.length, byState, pending: activeOf(op).length };
  }

  return {
    PARK_STATES,
    park,
    onDocked,
    resume,
    closed,
    lost,
    stateOf,
    isParked,
    parkOf,
    activeOf,
    summaryOf,
    _testing: { parkIdentity, dropKeyOf },
  };
}

// v4 (coord contract): the A-side delivery modules register this guard from a
// D1-owned file. While isParked answers, delivery/unload pause; onResume is the
// A-side telling D1 the trip resumed from park.stationID.
function createCargoParkGuard(deps = {}) {
  const lookupPark = typeof deps.lookupPark === "function" ? deps.lookupPark : () => null;
  const onResumePark = typeof deps.onResumePark === "function" ? deps.onResumePark : () => {};
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  return {
    isParked(characterID, deliveryID) {
      const found = lookupPark(characterID, deliveryID);
      const park = found && found.park ? found.park : null;
      if (!park || !PAUSING_STATES.has(String(park.state || ""))) return null;
      return {
        opID: found.opID || park.opID || null,
        stationID: toPositiveInt(found.stationID || park.stationID, 0) || null,
        officeID: toPositiveInt(found.officeID || park.officeID, 0) || null,
      };
    },
    onResume(characterID, deliveryID, park) {
      onResumePark({ characterID: toPositiveInt(characterID, 0), deliveryID, park: clone(park) }, now());
    },
  };
}

// Register on lane A v4's shared guard module (jobs/cargoParkGuard.js): D1
// calls this from the ops section once it can read the op rows.
function installCargoParkGuard(deps = {}) {
  if (!deps || typeof deps.lookupPark !== "function" || typeof deps.onResumePark !== "function") return false;
  let target = deps.guardModule || null;
  if (!target) {
    try { target = require("./jobs/cargoParkGuard"); } catch (_) { return false; }
  }
  if (!target || typeof target.registerCargoParkGuard !== "function") return false;
  target.registerCargoParkGuard(createCargoParkGuard(deps));
  return true;
}

// Register the guard on whichever A-side modules expose it (BC7: no edit here).
function registerCargoParkGuard(modules = {}, guard = null) {
  let registered = 0;
  for (const module of [modules.couriers, modules.centerHauls]) {
    if (guard && module && typeof module.registerCargoParkGuard === "function") {
      module.registerCargoParkGuard(guard);
      registered += 1;
    }
  }
  return registered;
}

module.exports = {
  createOpCargo, createCargoParkGuard, installCargoParkGuard, registerCargoParkGuard,
  parkIdentity, dropKeyOf, PARK_STATES,
};
