"use strict";

// LANE A2 (item 87, coord decision [87-d1-wiring]) - the A-side half of lane
// D1's op cargo custody: the move functions ops builds createOpCargo with
// (deps.opCargo) and the hauler trip reader (deps.opHaulTripOf).
//
// BC2 (Opus r3, binding): the drop happens when the hauler DOCKS at the rally
// station, never at issue time.
//   - courier: the contract's plastic wrap moves into the MEMBER's hangar at
//     the rally station (ownerID member, HANGAR flag). It is a raw contract
//     item: never the corp office. The existing deliver move works from
//     anywhere, so no pickup move is needed later.
//   - center haul: each carried line transfers from the source office to the
//     RALLY corp office under the op's key (the caller builds it, ending
//     ":drop"); the RESULT itemID is recorded because a stack merge at the
//     destination changes it (centerHauls.js:589-591). The delivery record
//     re-points fromOfficeID at the rally office in the SAME record save, so
//     the job's own unload and loss code read the new place.
//
// Every move is keyed and idempotent: a replay is a no-op. A refused/unknown
// piece of state hands back a failure (the caller retries), never a guess.

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

const HANGAR_FLAG = 4;
const COURIER_STAGES = new Set(["accepting", "travelling", "delivering"]);
const HAUL_STAGES = new Set(["outbound", "loading", "inbound", "unloading"]);

function createCorpOpCargoWiring(deps = {}) {
  const engine = deps.engine || null;
  const home = deps.home || null;
  const table = deps.table;
  const repo = typeof deps.repo === "function" ? deps.repo : null;
  const readContracts = typeof deps.readContracts === "function" ? deps.readContracts : null;
  const log = deps.log || null;

  // A delivery park row names its deliveryID but not its corp; the drop flow
  // passes the corp to dropHaul before writeDelivery, so remember it (also
  // after a restart: dropHaul replays first, then writeDelivery).
  const corpByDelivery = new Map();
  function rememberCorp(deliveryID, corporationID) {
    const id = String(deliveryID || "");
    const corp = toPositiveInt(corporationID, 0);
    if (!id || !corp) return;
    corpByDelivery.set(id, corp);
    if (corpByDelivery.size > 500) {
      const first = corpByDelivery.keys().next();
      if (!first.done) corpByDelivery.delete(first.value);
    }
  }

  function readRow(path) {
    if (!repo || !table) return null;
    try {
      const result = repo().read(table, path);
      return result && result.success ? result.data : null;
    } catch (_error) {
      return null;
    }
  }

  function writeRow(path, value) {
    if (!repo || !table) return { success: false, errorMsg: "OP_CARGO_REPO_UNAVAILABLE" };
    try {
      return repo().write(table, path, value) || { success: false, errorMsg: "OP_CARGO_WRITE_FAILED" };
    } catch (error) {
      return { success: false, errorMsg: error.message };
    }
  }

  // The courier wrap id comes from the contract itself, at drop time.
  function courierWrapOf(park) {
    if (!readContracts) return 0;
    try {
      const record = readContracts().getContractRecord(toPositiveInt(park && park.contractID, 0));
      return toPositiveInt(record && record.plasticWrapItemID, 0);
    } catch (_error) {
      return 0;
    }
  }

  // The office the haul's goods stand in: the trip reader put the delivery's
  // fromOfficeID on the park when the park was made.
  function sourceOfficeOf(park) {
    return toPositiveInt(park && park.officeID, 0);
  }

  // (characterID, { corporationID, opID }) -> the member's live trip, the
  // shape D1's opCargo parks: { tripKey, kind, contractID|deliveryID,
  // officeID?, itemKeys[] }.
  function opHaulTripOf(characterID, info = {}) {
    const id = toPositiveInt(characterID, 0);
    const corporationID = toPositiveInt(info && info.corporationID, 0);
    if (!id || !corporationID) return null;
    const courierRows = readRow(`/couriers/${corporationID}`) || {};
    for (const record of Object.values(courierRows)) {
      if (!record || toPositiveInt(record.memberID, 0) !== id) continue;
      if (!COURIER_STAGES.has(String(record.stage || ""))) continue;
      const contractID = toPositiveInt(record.contractID, 0);
      if (!contractID) continue;
      return { tripKey: `courier:${contractID}`, kind: "courier", contractID, itemKeys: [] };
    }
    const deliveryRows = readRow(`/deliveries/${corporationID}`) || {};
    for (const delivery of Object.values(deliveryRows)) {
      if (!delivery || toPositiveInt(delivery.memberID, 0) !== id) continue;
      if (!HAUL_STAGES.has(String(delivery.stage || ""))) continue;
      const deliveryID = String(delivery.deliveryID || "");
      if (!deliveryID) continue;
      const lines = Array.isArray(delivery.carried) && delivery.carried.length
        ? delivery.carried
        : Array.isArray(delivery.lines) ? delivery.lines : [];
      const itemKeys = lines
        .map((line) => ({ itemID: toPositiveInt(line && line.itemID, 0), quantity: toPositiveInt(line && line.quantity, 0) }))
        .filter((line) => line.itemID > 0);
      rememberCorp(deliveryID, corporationID);
      return {
        tripKey: `haul:${deliveryID}`,
        kind: "haul",
        deliveryID,
        officeID: toPositiveInt(delivery.fromOfficeID, 0),
        itemKeys,
      };
    }
    return null;
  }

  // BC2(iii): the wrap into the member's hangar at the rally station.
  function dropCourier(request = {}) {
    const itemID = toPositiveInt(request.itemID, 0);
    const ownerID = toPositiveInt(request.ownerID, 0) || toPositiveInt(request.memberID, 0);
    const locationID = toPositiveInt(request.locationID, 0);
    const flagID = toPositiveInt(request.flagID, HANGAR_FLAG);
    const key = String(request.key || "");
    if (!itemID || !ownerID || !locationID || !key) return { success: false, errorMsg: "OP_CARGO_DROP_INVALID" };
    if (!engine || !engine.itemStore || typeof engine.itemStore.transferItemToOwnerLocationIdempotent !== "function") {
      return { success: false, errorMsg: "OP_CARGO_ITEM_STORE_UNAVAILABLE" };
    }
    try {
      const moved = engine.itemStore.transferItemToOwnerLocationIdempotent(itemID, ownerID, locationID, flagID, null, {
        receiptKey: `playerCorp:${key}`,
        fingerprint: { itemID, ownerID, locationID, flagID },
      });
      return moved && moved.success === false ? moved : { success: true };
    } catch (error) {
      return { success: false, errorMsg: error.message };
    }
  }

  // BC2(ii): each carried line from its source office into the rally office,
  // through the corp hangar's keyed drop (idempotent, records the itemIDs).
  function dropHaul(request = {}) {
    const itemID = toPositiveInt(request.itemID, 0);
    const corporationID = toPositiveInt(request.ownerID, 0) || toPositiveInt(request.corporationID, 0);
    const officeID = toPositiveInt(request.locationID, 0);
    const fromOfficeID = toPositiveInt(request.fromOfficeID, 0);
    const quantity = toPositiveInt(request.quantity, 0) || undefined;
    const key = String(request.key || "");
    if (!itemID || !corporationID || !officeID || !key) return { success: false, errorMsg: "OP_CARGO_DROP_INVALID" };
    if (!home || typeof home.dropToHangar !== "function") return { success: false, errorMsg: "PLAYER_CORP_HANGAR_UNAVAILABLE" };
    rememberCorp(request.deliveryID, corporationID);
    try {
      const dropped = home.dropToHangar({
        corporationID,
        officeID,
        flagID: toPositiveInt(request.flagID, 0) || undefined,
        key: `playerCorp:${key}`,
        items: [{ itemID, quantity, receiptKey: `playerCorp:${key}` }],
        ...(fromOfficeID ? { fromOfficeID } : {}),
      });
      if (!dropped || dropped.success === false) return dropped || { success: false, errorMsg: "OP_CARGO_DROP_REFUSED" };
      const itemIDs = dropped.data && Array.isArray(dropped.data.itemIDs) ? dropped.data.itemIDs : [];
      return { success: true, resultItemID: toPositiveInt(itemIDs[0], 0) || itemID };
    } catch (error) {
      return { success: false, errorMsg: error.message };
    }
  }

  // BC2(ii): the delivery record reads the rally office from now on, in the
  // same save as the moved line identities (a stack merge keeps the moved id).
  function writeDelivery(park, fields = {}) {
    const deliveryID = String(park && park.deliveryID || "");
    // After a restart the op-end resume calls this before any trip read, so the
    // in-memory map is empty: the park row itself names the corp (D1 writes
    // corporationID at issue).
    const corporationID = toPositiveInt(park && park.corporationID, 0) || toPositiveInt(corpByDelivery.get(deliveryID), 0);
    if (!deliveryID || !corporationID) return { success: false, errorMsg: "OP_CARGO_WRITE_NO_CORP" };
    const path = `/deliveries/${corporationID}/${deliveryID}`;
    const record = readRow(path);
    if (!record || !record.deliveryID) return { success: false, errorMsg: "CENTER_HAUL_NOT_FOUND" };
    const moved = Array.isArray(fields.items) ? fields.items : [];
    const priorLines = Array.isArray(record.carried) && record.carried.length
      ? record.carried
      : Array.isArray(record.lines) ? record.lines : [];
    const nextLines = priorLines.map((line, index) => {
      // The drop moves the lines in order; a merged stack answers its new id.
      const result = moved[index] || moved.find((entry) => toPositiveInt(entry && entry.quantity, 0) === toPositiveInt(line && line.quantity, 0));
      const itemID = toPositiveInt(result && result.itemID, 0);
      return itemID && itemID !== toPositiveInt(line && line.itemID, 0) ? { ...line, itemID } : line;
    });
    const next = {
      ...record,
      fromOfficeID: toPositiveInt(fields.fromOfficeID, 0) || record.fromOfficeID,
      ...(moved.length && priorLines.length ? (Array.isArray(record.carried) && record.carried.length
        ? { carried: nextLines } : { lines: nextLines }) : {}),
      ...(fields.cargoPark ? { cargoPark: { ...fields.cargoPark } } : {}),
    };
    const written = writeRow(path, next);
    if (written.success === false && log) log.warn(`[PlayerCorpOpCargo] delivery ${deliveryID} re-point failed: ${written.errorMsg}`);
    return written;
  }

  // The trip continues from the rally under its own delivery code: the courier
  // deliver move works from anywhere; a haul unloads from the rally office the
  // record now names. Nothing moves here; a missing record is a failure.
  function resumeTrip(park = {}) {
    if (String(park.kind || "") === "courier") {
      return toPositiveInt(park.contractID, 0) > 0 ? { success: true } : { success: false, errorMsg: "OP_CARGO_TRIP_INVALID" };
    }
    const deliveryID = String(park.deliveryID || "");
    // A restart's resume has no remembered trip read: the park's own corp.
    const corporationID = toPositiveInt(park.corporationID, 0) || toPositiveInt(corpByDelivery.get(deliveryID), 0);
    if (!deliveryID || !corporationID) return { success: false, errorMsg: "OP_CARGO_RESUME_NO_CORP" };
    const record = readRow(`/deliveries/${corporationID}/${deliveryID}`);
    return record && record.deliveryID ? { success: true } : { success: false, errorMsg: "CENTER_HAUL_NOT_FOUND" };
  }

  return Object.freeze({
    opHaulTripOf,
    opCargo: Object.freeze({
      dropCourier,
      dropHaul,
      writeDelivery,
      resumeTrip,
      sourceOfficeOf,
      courierWrapOf,
    }),
  });
}

module.exports = { createCorpOpCargoWiring };
