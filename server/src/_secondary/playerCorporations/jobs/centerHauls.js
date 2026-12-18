"use strict";

const statsHooks = require("../stats/statsHooks");
const { WARN_DAYS } = require("../structures/fuel");
const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("./couriers");
const { GAS_GROUP_IDS } = require("../planner/staticDataAdapter");
const { createMemberLedger } = require("../members/memberLedger");
const { countsAsHauler } = require("./haulerPredicate");
const { cargoParkOf, resumePark, cargoParkWrite } = require("./cargoParkGuard");

// The haul engine of the operation centers (step 7; also phase 5 of the
// specialized haulers). A delivery is the mod's own haul order: one kind of
// goods from one corp office to another. The planner makes them (step 8a,
// lib/jobs/plannerDeliveries); this module flies them. It is shaped on
// lib/jobs/couriers: every delivery is a record saved BEFORE each stage is
// acted on, so a restart resumes and never moves anything twice.
//
//   waiting    created, no Hauler has taken it
//   outbound   a Hauler boarded a hull and flies to the source office
//   loading    the load is fixed (what the boarded hull's holds take)
//   inbound    flying to the destination office
//   unloading  the carried stacks move to the destination office, keyed
//   done / failed  the record leaves; a line is kept in the log
//
// The goods do not move into the ship (the ship is not in space and ships do
// not change station here except with their pilot). They stay in the source
// office until unloading; the record's `carried` list IS the reservation, so
// anything that reads deliveries must treat those items as in transit.
//
// Hauler pilots only. Haulers travel freely: a Hauler that delivered now
// lives at the destination (deps.relocateHauler). Trips are timed like
// couriers' (TRIP_BASE_MS plus TRIP_PER_JUMP_MS a jump); no danger on the way.
//
// Records: /deliveries/<corp>/<deliveryID>, the last deliveries at
// /deliveryLog/<corp>, assignment waits at /deliveryWaits/<corp>.
//
// The Hauler is held in the member ledger (lib/members/memberLedger, kind
// "haul", ref "haul:<deliveryID>") from before the delivery is assigned until
// it closes or is cancelled; only a Hauler the ledger calls free takes one.
//
// On the work queue (lib/jobs/workQueue, work queue step 2): given deps.queue
// this module registers a "haul" consumer and its tick only advances the
// deliveries in flight and publishes the waiting ones as orders; the corp
// pass (lib/jobs/industryWorker) then runs the queue's one dispatcher for every
// type, which hands them to free Haulers. Without a
// queue, tick hands them out itself (the same fit and start code).

const KINDS = Object.freeze(["ore", "minerals", "salvage", "ships", "items"]);
const PRIORITIES = Object.freeze(["urgent", "normal", "leftover"]);
const PRIORITY_RANK = Object.freeze({ urgent: 0, normal: 1, leftover: 2 });
// What a delivery may say about its queue priority itself (kit deliveries).
const QUEUE_PRIORITIES = Object.freeze(["urgent", "high"]);
const ASTEROID_CATEGORY_ID = 25;
const SHIP_CATEGORY_ID = 6;
const MINERAL_GROUP_ID = 18;
const ICE_PRODUCT_GROUP_ID = 423;
const SALVAGE_GROUP_ID = 754;
// Cargo containers, secure containers, audit log containers, freight containers.
const CONTAINER_GROUP_IDS = new Set([12, 340, 448, 649]);
// Destination divisions a delivery may name (step 8b); without one the kind
// decides. "trade" (V-3): goods from the trade division land in it.
const DIVISIONS = Object.freeze(["consumables", "industry", "trade"]);
const MAX_LOG = 20;
const MAX_LIST = 10;
const MAX_WAITS = 500;
const WAIT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_STAGES = Object.freeze(["outbound", "loading", "inbound", "unloading", "done"]);
// A delivery that still holds its goods: the planner (step 8a) treats them as claimed.
const OPEN_STAGES = Object.freeze(["waiting", "outbound", "loading", "inbound", "unloading"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// What kind of goods a type is: one of KINDS, or "assembledShip" and
// "container" for what a delivery never carries. type: { groupID, categoryID,
// singleton } (singleton from the item; a type has none).
function kindOf(type) {
  const groupID = toPositiveInt(type && type.groupID, 0);
  const categoryID = toPositiveInt(type && type.categoryID, 0);
  const singleton = Number(type && type.singleton) > 0;
  if (categoryID === SHIP_CATEGORY_ID) return singleton ? "assembledShip" : "ships";
  if (singleton && CONTAINER_GROUP_IDS.has(groupID)) return "container";
  // Asteroid category: ore, ice and gas clouds as eve.js holds them. The gas
  // groups are named too, in case a build keeps clouds in another category.
  if (categoryID === ASTEROID_CATEGORY_ID || GAS_GROUP_IDS.has(groupID)) return "ore";
  if (groupID === MINERAL_GROUP_ID || groupID === ICE_PRODUCT_GROUP_ID) return "minerals";
  if (groupID === SALVAGE_GROUP_ID) return "salvage";
  return "items";
}

function quantityOf(item) {
  if (!item) return 0;
  return Number(item.singleton) === 1 ? 1 : toPositiveInt(item.stacksize !== undefined ? item.stacksize : item.quantity, 0);
}

// The location IDs an office's items sit under (wiring gives the office, its
// folder and its item; the office ID alone without them).
function officeLocations(office) {
  const ids = Array.isArray(office && office.locationIDs) && office.locationIDs.length ? office.locationIDs : [office && office.officeID];
  return ids.map(Number).filter((id) => id > 0);
}

// An item is in an office: the corp still owns it there (any division).
function inOffice(corpID, office, item) {
  if (!office || !item || toPositiveInt(item.ownerID, 0) !== corpID) return false;
  return item.locationID === undefined || officeLocations(office).includes(Number(item.locationID));
}

function createCenterHauls(deps = {}) {
  const { readMembers, holdProfile, listOfficeItem, transferItem, officeByID, divisionFlag, typeOf, jumps, hullsAt, repo, table } = deps;
  for (const [name, value] of Object.entries({ readMembers, holdProfile, listOfficeItem, transferItem, officeByID, divisionFlag, typeOf, jumps, hullsAt, repo, table })) {
    if (!value) throw new TypeError(`createCenterHauls requires ${name}`);
  }
  // (memberID, hullID, expectedHullID) -> { success, errorMsg }; optional.
  const setActiveHull = typeof deps.setActiveHull === "function" ? deps.setActiveHull : null;
  // (corporationID, fromSystemID, toSystemID) -> { jumps, detoured } | null:
  // the danger-aware trip (playerCorpDanger's reds); optional.
  const planTrip = typeof deps.planTrip === "function" ? deps.planTrip : null;
  // (memberID, stationID, hullID) -> { success, errorMsg }: the Hauler now lives at the station, its hull with it.
  const relocateHauler = typeof deps.relocateHauler === "function" ? deps.relocateHauler : null;
  // ({ characterID, corporationID, solarSystemID, key }) -> { success, errorMsg }:
  // the member's ship loss (73c), booked once under the trip's key; optional.
  const recordLoss = typeof deps.recordLoss === "function" ? deps.recordLoss : null;
  // (itemID, quantity) -> { success }: removes carried goods lost with the
  // ship from the source office (73c); optional, a missing one only warns.
  const consumeItem = typeof deps.consumeItem === "function" ? deps.consumeItem : null;
  // (characterID) -> { key } | null: the member's last booked loss (73c). The
  // key check makes a replayed settle a no-op for any downtime, not only while
  // the member is still podded; optional (without it, the PODDED refusal is the
  // only guard).
  const lastLossOf = typeof deps.lastLossOf === "function" ? deps.lastLossOf : null;
  // (stationID) -> solarSystemID, for the trip from where a Hauler stands.
  const systemOf = typeof deps.systemOf === "function" ? deps.systemOf : () => 0;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // The member ledger; one of its own over the same table when none is given.
  const ledger = deps.ledger || createMemberLedger({ repo, table, now, log });
  const stationName = typeof deps.stationName === "function" ? deps.stationName : (id) => `station ${id}`;
  const queue = deps.queue || null;
  const notes = new Map(); // corpID -> [text]: why deliveries wait (without a queue)
  let counter = 0;
  // Item 87 P1 (owner Q6): the flight is the truth for a hauler trip.
  // flightTrip(request) -> { startedAtMs, arriveAtMs, flightID } | null |
  // { success: false }: the free Hauler's mover flies the leg and its own ETA
  // is the arrival. Without it (no flight, switch off) the old clock stands.
  const flightTrip = typeof deps.flightTrip === "function" ? deps.flightTrip : null;
  // Item 87 R12: heldByOp(memberID) -> true when a corp operation holds the
  // member; such a Hauler is never given a haul (the planner takes another).
  const heldByOp = typeof deps.heldByOp === "function" ? deps.heldByOp : () => false;

  // The leg's arrival: the flight's ETA when the mover flew, else the old
  // trip clock. Never both: the record follows the flight (no lerp).
  function arrivalOf(request, fallbackMs) {
    if (!flightTrip) return { arriveAtMs: fallbackMs };
    let planned = null;
    try {
      planned = flightTrip(request);
    } catch (error) {
      warn(`flight trip failed for ${request.characterID}, using the trip clock: ${error.message}`);
      planned = null;
    }
    if (planned && planned.success !== false) {
      // The mover's planTrip answers { success: true, data: { arriveAtMs } };
      // an adapter that answers the trip flat is read too.
      const data = planned.data && Number(planned.data.arriveAtMs) > 0 ? planned.data : planned;
      if (Number(data.arriveAtMs) > 0) {
        return { arriveAtMs: Number(data.arriveAtMs), flightID: data.flightID || null,
          flightStartedAtMs: Number(data.startedAtMs) || 0 };
      }
    }
    if (planned && planned.success === false) warn(`flight trip refused (${planned.errorMsg}); using the trip clock`);
    return { arriveAtMs: fallbackMs };
  }

  function warn(message) {
    if (log) log.warn(`[centerHauls] ${message}`);
  }

  const pathOf = (corpID, deliveryID) => `/deliveries/${corpID}/${deliveryID}`;
  const refOf = (deliveryID) => `haul:${deliveryID}`;
  // Refusals from recordLoss that mean the member's ship is already gone: the
  // loss was booked (under this or another key) and must not be booked twice.
  const HULL_ALREADY_GONE = new Set(["PLAYER_CORP_MEMBER_PODDED", "PLAYER_CORP_MEMBER_NO_SHIP"]);

  function read(path) {
    const result = repo.read(table, path);
    return result && result.success ? result.data : null;
  }

  function deliveries(corpID) {
    const data = read(`/deliveries/${corpID}`) || {};
    return Object.values(data).filter((entry) => entry && entry.deliveryID);
  }

  function save(corpID, delivery) {
    repo.write(table, pathOf(corpID, delivery.deliveryID), delivery);
  }

  function activeOf(corpID, memberID) {
    return deliveries(corpID).find((entry) => entry.memberID === memberID && ACTIVE_STAGES.includes(entry.stage)) || null;
  }

  function unitVolume(kind, type) {
    const volume = Number(type && type.volume) || 0;
    const packaged = Number(type && type.packagedVolume) || 0;
    return kind === "ships" && packaged > 0 ? packaged : volume;
  }

  function loadOf(kind, lines) {
    return lines.map((line) => ({ typeID: line.typeID, quantity: line.quantity, unitVolume: unitVolume(kind, typeOf(line.typeID)) }));
  }

  function m3Of(kind, lines) {
    return lines.reduce((sum, line) => sum + (Number(line.quantity) || 0) * unitVolume(kind, typeOf(line.typeID)), 0);
  }

  function levelsOf(member) {
    return new Map(Object.entries((member && member.skills) || {}).map(([typeID, level]) => [Number(typeID), Number(level) || 0]));
  }

  function memberOf(corpID, memberID) {
    return (readMembers(corpID) || []).find((member) => member.memberID === memberID) || null;
  }

  // 73c: the delivery's own hull by itemID (never the active hull: a refused
  // board() leaves another ship active). known=false without a recorded hull.
  function hullItemOf(corpID, delivery) {
    const hullID = delivery && delivery.hullID;
    if (!hullID) return { known: false, itemID: 0 };
    const member = memberOf(corpID, toPositiveInt(delivery.memberID, 0));
    const hull = member && Array.isArray(member.hulls) ? member.hulls.find((entry) => entry.hullID === hullID) : null;
    return hull ? { known: true, itemID: toPositiveInt(hull.itemID, 0) } : { known: true, itemID: 0 };
  }

  function tripMs(fromSystemID, toSystemID, tripJumps = null) {
    const recorded = Number.isFinite(Number(tripJumps)) && Number(tripJumps) >= 0 ? Number(tripJumps) : null;
    const count = recorded !== null ? recorded : jumps(fromSystemID, toSystemID);
    return TRIP_BASE_MS + TRIP_PER_JUMP_MS * (Number.isFinite(count) && count > 0 ? count : 0);
  }

  // A danger detour (playerCorpDanger) is taken when one exists: a delivery
  // has no contract time to keep, so it never waits. `tripJumps` is recorded,
  // so a restart and the presence replay measure the same leg.
  function tripPlan(corpID, fromSystemID, toSystemID) {
    let chosen = jumps(fromSystemID, toSystemID);
    if (!(Number.isFinite(chosen) && chosen > 0)) chosen = 0;
    if (planTrip) {
      try {
        const planned = planTrip(corpID, fromSystemID, toSystemID);
        const detourJumps = planned && Number.isFinite(Number(planned.jumps)) ? Number(planned.jumps) : NaN;
        if (planned && planned.detoured && detourJumps >= 0) chosen = detourJumps;
      } catch (error) {
        warn(`corp=${corpID} danger trip ${fromSystemID}->${toSystemID} unreadable: ${error.message}`);
      }
    }
    return { ms: TRIP_BASE_MS + TRIP_PER_JUMP_MS * chosen, jumps: chosen };
  }

  // The lines of a delivery of this kind, checked against the items now:
  // { lines } or { errorMsg }. One line per stack (itemID).
  function checkLines(corpID, kind, rawLines) {
    const lines = [];
    for (const line of Array.isArray(rawLines) ? rawLines : []) {
      const itemID = toPositiveInt(line && line.itemID, 0);
      const quantity = toPositiveInt(line && line.quantity, 0);
      if (!itemID || !quantity) return { errorMsg: "CENTER_HAUL_LINE_INVALID" };
      // One line per stack: unloading moves each stack once, keyed by its itemID.
      if (lines.some((entry) => entry.itemID === itemID)) return { errorMsg: "CENTER_HAUL_LINE_DUPLICATE" };
      const item = listOfficeItem(itemID);
      if (!item || toPositiveInt(item.ownerID, corpID) !== corpID) return { errorMsg: "CENTER_HAUL_ITEM_GONE" };
      const typeID = toPositiveInt(item.typeID, 0) || toPositiveInt(line.typeID, 0);
      const found = kindOf({ ...(typeOf(typeID) || {}), singleton: item.singleton });
      if (found === "assembledShip") return { errorMsg: "CENTER_HAUL_ASSEMBLED_SHIP" };
      if (found === "container") return { errorMsg: "CENTER_HAUL_CONTAINER" };
      if (found !== kind) return { errorMsg: "CENTER_HAUL_MIXED_KIND" };
      lines.push({ itemID, typeID, quantity: Math.min(quantity, quantityOf(item) || quantity) });
    }
    if (!lines.length) return { errorMsg: "CENTER_HAUL_NO_LINES" };
    return { lines };
  }

  // Adds lines to a delivery still waiting for a Hauler (one that has been
  // taken is not touched): the lines are checked as create() does, a stack
  // the delivery already carries gains the quantity (up to the stack).
  function extend(corporationID, deliveryID, rawLines) {
    const corpID = toPositiveInt(corporationID, 0);
    const delivery = read(pathOf(corpID, String(deliveryID)));
    if (!delivery || !delivery.deliveryID) return { success: false, errorMsg: "CENTER_HAUL_NOT_FOUND" };
    if (delivery.stage !== "waiting") return { success: false, errorMsg: "CENTER_HAUL_NOT_WAITING" };
    const checked = checkLines(corpID, delivery.kind, rawLines);
    if (checked.errorMsg) return { success: false, errorMsg: checked.errorMsg };
    const lines = delivery.lines.map((line) => ({ ...line }));
    for (const line of checked.lines) {
      const have = lines.find((entry) => entry.itemID === line.itemID);
      if (!have) {
        lines.push(line);
        continue;
      }
      const item = listOfficeItem(line.itemID);
      have.quantity = Math.min(have.quantity + line.quantity, quantityOf(item) || have.quantity + line.quantity);
    }
    const record = { ...delivery, lines };
    save(corpID, record);
    return { success: true, data: record };
  }

  // Creates a waiting delivery. delivery: { kind, priority, fromOfficeID,
  // toOfficeID, lines: [{ itemID, typeID, quantity }], reason }.
  function create(corporationID, delivery = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return { success: false, errorMsg: "CENTER_HAUL_CORP_REQUIRED" };
    const kind = String(delivery.kind || "");
    if (!KINDS.includes(kind)) return { success: false, errorMsg: "CENTER_HAUL_KIND_UNKNOWN" };
    const priority = delivery.priority === undefined ? "normal" : String(delivery.priority);
    if (!PRIORITIES.includes(priority)) return { success: false, errorMsg: "CENTER_HAUL_PRIORITY_UNKNOWN" };
    const fromOfficeID = toPositiveInt(delivery.fromOfficeID, 0);
    const toOfficeID = toPositiveInt(delivery.toOfficeID, 0);
    if (!fromOfficeID || !toOfficeID || fromOfficeID === toOfficeID) return { success: false, errorMsg: "CENTER_HAUL_SAME_OFFICE" };
    if (!officeByID(corpID, fromOfficeID) || !officeByID(corpID, toOfficeID)) return { success: false, errorMsg: "CENTER_HAUL_NO_OFFICE" };
    const checked = checkLines(corpID, kind, delivery.lines);
    if (checked.errorMsg) return { success: false, errorMsg: checked.errorMsg };
    const lines = checked.lines;
    const createdAtMs = now();
    let deliveryID = `${createdAtMs}-${counter += 1}`;
    while ((read(pathOf(corpID, deliveryID)) || {}).deliveryID) deliveryID = `${createdAtMs}-${counter += 1}`;
    const record = {
      deliveryID, kind, priority, fromOfficeID, toOfficeID, lines,
      reason: String(delivery.reason || "").slice(0, 200), createdAtMs, stage: "waiting",
      // Step 8b: a supply delivery names its destination division (consumables).
      ...(DIVISIONS.includes(delivery.division) ? { division: delivery.division } : {}),
      // Work queue priorities: the planner's facts, so the producer reads no eve.js.
      // A fuel delivery's days of fuel the structure had left; a supply
      // delivery's charge types the base held none of.
      ...((typeof delivery.daysLeft === "number" || (typeof delivery.daysLeft === "string" && delivery.daysLeft.trim() !== "")) &&
        Number.isFinite(Number(delivery.daysLeft)) ? { daysLeft: Number(delivery.daysLeft) } : {}),
      ...(Array.isArray(delivery.emptyTypes) && delivery.emptyTypes.length
        ? { emptyTypes: delivery.emptyTypes.map((typeID) => toPositiveInt(typeID, 0)).filter(Boolean) } : {}),
      // A kit delivery (P2-2b): the ship order it serves, and the queue priority
      // that order's work carries (urgent, or high with a head start adjustment).
      ...(delivery.orderKey ? { orderKey: String(delivery.orderKey).slice(0, 80) } : {}),
      ...(QUEUE_PRIORITIES.includes(delivery.queuePriority) ? { queuePriority: delivery.queuePriority } : {}),
      ...(Number.isFinite(Number(delivery.headStartAdjustMin)) && Number(delivery.headStartAdjustMin) !== 0
        ? { headStartAdjustMin: Math.round(Number(delivery.headStartAdjustMin)) } : {}),
    };
    save(corpID, record);
    return { success: true, data: record };
  }

  // The member boards the hull (idempotent). A refusal is only a warning.
  function board(delivery) {
    if (!delivery.hullID || !setActiveHull) return;
    let result = null;
    try {
      result = setActiveHull(delivery.memberID, delivery.hullID);
    } catch (error) {
      result = { success: false, errorMsg: error.message };
    }
    if (result && result.success === false) warn(`member ${delivery.memberID} could not board ${delivery.hullID}: ${result.errorMsg}`);
  }

  // Back to the previous ship, only when the delivery's hull is still the active one.
  function leaveHull(delivery) {
    if (!delivery.hullID || !setActiveHull) return;
    const leave = (previousID) => {
      try {
        return setActiveHull(delivery.memberID, previousID, delivery.hullID);
      } catch (error) {
        return { success: false, errorMsg: error.message };
      }
    };
    let result = leave(delivery.previousHullID || null);
    if (result && result.success === false && delivery.previousHullID && result.errorMsg === "PLAYER_CORP_MEMBER_NO_SHIP") result = leave(null);
    if (result && result.success === false) warn(`member ${delivery.memberID} could not leave ${delivery.hullID}: ${result.errorMsg}`);
  }

  // The record leaves; a line stays in the log (last MAX_LOG).
  function close(corpID, delivery, stage, extra = {}) {
    const history = ((read(`/deliveryLog/${corpID}`) || {}).lines || []).filter((line) => line.deliveryID !== delivery.deliveryID);
    history.unshift({
      deliveryID: delivery.deliveryID, kind: delivery.kind, priority: delivery.priority, memberID: delivery.memberID || null,
      fromOfficeID: delivery.fromOfficeID, toOfficeID: delivery.toOfficeID, stage, m3: extra.m3 || 0,
      note: delivery.note || null, atMs: now(),
    });
    repo.write(table, `/deliveryLog/${corpID}`, { lines: history.slice(0, MAX_LOG) });
    repo.remove(table, pathOf(corpID, delivery.deliveryID));
    if (delivery.memberID) ledger.release(corpID, delivery.memberID, refOf(delivery.deliveryID));
  }

  function recordWait(corpID, delivery) {
    const nowMs = now();
    const entries = ((read(`/deliveryWaits/${corpID}`) || {}).entries || [])
      .filter((entry) => nowMs - Number(entry.assignedAtMs) <= WAIT_KEEP_MS && entry.deliveryID !== delivery.deliveryID);
    entries.push({ deliveryID: delivery.deliveryID, createdAtMs: delivery.createdAtMs, assignedAtMs: delivery.assignedAtMs });
    repo.write(table, `/deliveryWaits/${corpID}`, { entries: entries.slice(-MAX_WAITS) });
  }

  // Free Hauler pilots: docked, holding nothing in the ledger.
  function freeHaulers(corpID) {
    const held = new Set(ledger.list(corpID).map((entry) => entry.memberID));
    return (readMembers(corpID) || []).filter((member) => countsAsHauler(member) &&
      member.docked !== false && Array.isArray(member.hulls) && member.hulls.length > 0 && Number(member.homeStationID) > 0 &&
      !held.has(toPositiveInt(member.memberID, 0)) && !heldByOp(toPositiveInt(member.memberID, 0)));
  }

  // The best hull this free Hauler has for the delivery, or null: { result,
  // away, source }. `away` is the jumps from where it stands to the source.
  function fitOf(corpID, delivery, member, source) {
    let result = null;
    try {
      result = holdProfile.shipFor(hullsAt(member, member.homeStationID, corpID) || [], loadOf(delivery.kind, delivery.lines), levelsOf(member));
    } catch (error) {
      warn(`corp=${corpID} member=${member.memberID} holds unreadable: ${error.message}`);
    }
    if (!result || !result.hull) return null;
    const count = jumps(systemOf(member.homeStationID), source.solarSystemID);
    return { result, away: Number.isFinite(count) ? count : Infinity, source };
  }

  // Takes the waiting delivery for the member: the ledger claim (a no-op when
  // the queue's dispatcher made it), the record saved as outbound, the wait
  // logged, the hull boarded. { success, errorMsg }.
  function begin(corpID, delivery, member, fit) {
    const held = ledger.claim(corpID, member.memberID, { kind: "haul", ref: refOf(delivery.deliveryID), label: `Hauling ${delivery.kind}` });
    if (!held.success) {
      warn(`corp=${corpID} member=${member.memberID} not held for delivery ${delivery.deliveryID}: ${held.errorMsg}`);
      return { success: false, errorMsg: held.errorMsg };
    }
    const nowMs = now();
    const outbound = tripPlan(corpID, systemOf(member.homeStationID), fit.source.solarSystemID);
    // Item 87: the flight is the truth when the mover flew; the danger trip
    // clock (v4 tripPlan, detour jumps) is the fallback.
    const departure = arrivalOf({
      characterID: toPositiveInt(member.memberID, 0),
      kind: "center_haul_out",
      deliveryID: delivery.deliveryID,
      fromSystemID: systemOf(member.homeStationID),
      fromStationID: member.homeStationID,
      toSystemID: fit.source.solarSystemID,
      toStationID: fit.source.stationID,
      ownerID: refOf(delivery.deliveryID),
    }, nowMs + outbound.ms);
    const assigned = {
      ...delivery, stage: "outbound", memberID: member.memberID, hullID: fit.result.hull.hullID, hullTypeID: fit.result.hull.typeID,
      previousHullID: member.activeHullID || null, assignedAtMs: nowMs, fromStationID: member.homeStationID, departAtMs: nowMs,
      ...(departure.flightID ? { flightID: departure.flightID } : {}),
      ...(departure.flightStartedAtMs ? { flightStartedAtMs: departure.flightStartedAtMs } : {}),
      arriveAtMs: departure.arriveAtMs,
      ...(departure.flightID ? {} : { tripJumps: outbound.jumps }),
    };
    save(corpID, assigned);
    recordWait(corpID, assigned);
    board(assigned);
    return { success: true };
  }

  // Hands the waiting deliveries to free Haulers (without a queue). Urgent and
  // normal deliveries come first, so a leftover only gets a Hauler none of
  // them could use. A Hauler the ledger refuses is passed over for the next
  // best one, not for the whole delivery.
  function assign(corpID) {
    const waiting = deliveries(corpID).filter((entry) => entry.stage === "waiting")
      .sort((a, b) => (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) ||
        (Number(a.createdAtMs) - Number(b.createdAtMs)) || String(a.deliveryID).localeCompare(String(b.deliveryID)));
    const lines = [];
    const free = freeHaulers(corpID);
    for (const delivery of waiting) {
      if (!free.length) break;
      const source = officeByID(corpID, delivery.fromOfficeID);
      if (!source) continue;
      const fits = [];
      for (const member of free) {
        const fit = fitOf(corpID, delivery, member, source);
        if (fit) fits.push({ member, fit });
      }
      // The most of the load first, then the nearest, then the lowest id.
      fits.sort((a, b) => (b.fit.result.m3 - a.fit.result.m3) || (a.fit.away - b.fit.away) ||
        (a.member.memberID - b.member.memberID));
      if (!fits.length) {
        lines.push(`No free Hauler has a hold for ${delivery.kind} at ${stationName(source.stationID)}`);
        continue;
      }
      for (const { member, fit } of fits) {
        free.splice(free.indexOf(member), 1);
        if (begin(corpID, delivery, member, fit).success) break;
      }
    }
    notes.set(corpID, [...new Set(lines)].slice(0, MAX_LIST));
  }

  // The queue's view of a waiting delivery (work queue 3.2): urgent and normal
  // as they are, leftover low; waiting since it was made.
  const QUEUE_PRIORITY = Object.freeze({ urgent: "urgent", normal: "normal", leftover: "low" });
  const DAY_MS = 24 * 60 * 60 * 1000;

  // The priority and reason of a waiting delivery (work queue plan 2.6, Q15):
  // fuel for a structure with under WARN_DAYS of fuel left is urgent, ammo for a
  // base with none of a charge is high, the rest as the delivery says.
  function queuePriorityOf(corpID, delivery) {
    const base = { priority: QUEUE_PRIORITY[delivery.priority] || "normal", reason: delivery.reason || null };
    // A kit delivery carries the priority of the ship order it serves.
    if (QUEUE_PRIORITIES.includes(delivery.queuePriority)) {
      return {
        priority: delivery.queuePriority, reason: base.reason,
        ...(Number(delivery.headStartAdjustMin) ? { headStartAdjustMin: Number(delivery.headStartAdjustMin) } : {}),
      };
    }
    const office = () => officeByID(corpID, delivery.toOfficeID);
    const placeName = () => {
      const found = office();
      return found ? stationName(found.stationID) : `office ${delivery.toOfficeID}`;
    };
    if (delivery.daysLeft !== undefined && Number.isFinite(Number(delivery.daysLeft)) && base.priority === "normal") {
      // Counted down from when the planner wrote it.
      const left = Number(delivery.daysLeft) - Math.max(0, now() - (Number(delivery.createdAtMs) || now())) / DAY_MS;
      if (left < WARN_DAYS) {
        const days = Math.max(0, Math.floor(left));
        return { priority: "urgent", reason: `fuel for ${placeName()}: ${days < 1 ? "less than a day" : `${days} ${days === 1 ? "day" : "days"}`} left` };
      }
    }
    if (Array.isArray(delivery.emptyTypes) && delivery.emptyTypes.length && base.priority === "normal") {
      return { priority: "high", reason: `ammo for ${placeName()}: none on hand` };
    }
    return base;
  }
  const orderIDOf = (deliveryID) => `haul:${deliveryID}`;
  const deliveryIDOf = (order) => String((order.payload && order.payload.deliveryID) || "");

  // The waiting deliveries as the orders the queue should hold. A delivery
  // that has started (outbound and on) is not listed: its order is assigned,
  // and once the delivery closes the order goes with it.
  function publish(corpID) {
    if (!queue) return;
    const orders = deliveries(corpID).filter((entry) => entry.stage === "waiting").map((delivery) => ({
      orderID: orderIDOf(delivery.deliveryID),
      type: "haul",
      label: `Hauling ${delivery.kind}`,
      ...queuePriorityOf(corpID, delivery),
      readySinceMs: Number(delivery.createdAtMs) || undefined,
      needs: { roles: ["hauler"] },
      payload: { deliveryID: delivery.deliveryID },
    }));
    queue.publish(corpID, "deliveries", orders);
  }

  // The delivery behind an order while it still waits for a Hauler.
  function waitingOf(corpID, order) {
    const delivery = read(pathOf(corpID, deliveryIDOf(order)));
    return delivery && delivery.deliveryID && delivery.stage === "waiting" ? delivery : null;
  }

  if (queue) {
    queue.consumer({
      type: "haul",
      roles: ["hauler"],
      kind: "haul",
      // The ref this module reports to the ledger.
      hold: (corpID, order) => {
        const delivery = waitingOf(corpID, order);
        return { kind: "haul", ref: refOf(deliveryIDOf(order)), label: `Hauling ${delivery ? delivery.kind : "goods"}` };
      },
      fit: (corpID, order, member) => {
        const delivery = waitingOf(corpID, order);
        const source = delivery ? officeByID(corpID, delivery.fromOfficeID) : null;
        if (!source) return null;
        if (!(countsAsHauler(member) && Array.isArray(member.hulls) && member.hulls.length > 0 &&
          Number(member.homeStationID) > 0)) return null;
        const fit = fitOf(corpID, delivery, member, source);
        if (!fit) return { blocked: `No free Hauler has a hold for ${delivery.kind} at ${stationName(source.stationID)}` };
        // The most of the load first, then the nearest (jumps; unknown last).
        return { cost: -fit.result.m3 * 1e6 + (Number.isFinite(fit.away) ? fit.away : 1e5), data: fit };
      },
      start: (corpID, order, member, fit) => {
        const delivery = waitingOf(corpID, order);
        if (!delivery) return { success: false, errorMsg: "DELIVERY_GONE" };
        const began = begin(corpID, delivery, member, fit);
        return began.success ? { success: true, ref: pathOf(corpID, delivery.deliveryID) } : began;
      },
      // Done once the delivery closed or was cancelled. One still waiting means
      // the start never got as far as saving it: the order goes and the
      // producer lists the delivery again.
      finished: (corpID, order) => {
        const delivery = read(pathOf(corpID, deliveryIDOf(order)));
        return !(delivery && delivery.deliveryID) || delivery.stage === "waiting";
      },
    });
  }

  // Shares what the holds take (rows: [{ typeID, quantity, flagID }]) out to
  // the stacks (found: [{ itemID, typeID, quantity }], which gain `left`), in
  // stack order per type: { carried: [{ itemID, typeID, quantity, flagID }], m3 }.
  function distribute(kind, rows, found) {
    const carried = [];
    let m3 = 0;
    for (const row of rows) {
      let room = row.quantity;
      for (const line of found) {
        if (room <= 0) break;
        if (line.typeID !== row.typeID || line.left === 0) continue;
        const left = line.left === undefined ? line.quantity : line.left;
        const take = Math.min(room, left);
        if (take <= 0) continue;
        line.left = left - take;
        room -= take;
        // A stack split over two holds is still one stack: one carried line, moved once.
        const prior = carried.find((entry) => entry.itemID === line.itemID);
        if (prior) prior.quantity += take;
        else carried.push({ itemID: line.itemID, typeID: line.typeID, quantity: take, flagID: row.flagID });
        m3 += take * unitVolume(kind, typeOf(line.typeID));
      }
    }
    return { carried, m3 };
  }

  // Fixes the load from what is in the source office now, on the boarded hull.
  function load(corpID, delivery) {
    const member = memberOf(corpID, delivery.memberID);
    const source = officeByID(corpID, delivery.fromOfficeID);
    const found = [];
    const missing = [];
    for (const line of delivery.lines) {
      // Only a stack the corp still holds in the source office is carried: one a
      // player took to their own hangar, fitted or sent elsewhere is gone.
      const item = listOfficeItem(line.itemID);
      const have = inOffice(corpID, source, item) ? quantityOf(item) : 0;
      const quantity = Math.min(line.quantity, have);
      if (quantity > 0) found.push({ itemID: line.itemID, typeID: line.typeID, quantity });
      else missing.push(line.itemID);
    }
    const noteParts = missing.length ? [`item ${missing.join(", ")} is gone`] : [];
    let carried = [];
    let m3 = 0;
    if (found.length) {
      let result = null;
      try {
        result = holdProfile.shipFor([{ hullID: delivery.hullID, typeID: delivery.hullTypeID }], loadOf(delivery.kind, found), levelsOf(member));
      } catch (error) {
        warn(`corp=${corpID} delivery ${delivery.deliveryID} holds unreadable: ${error.message}`);
      }
      // A stack's share of what a hold takes, in line order per type.
      const rows = result ? result.carried.filter((row) => holdProfile.accepts(row.typeID, row.flagID)) : [];
      const shared = distribute(delivery.kind, rows, found);
      carried = shared.carried;
      m3 = shared.m3;
      if (rows.length < (result ? result.carried.length : 0)) noteParts.push("a hold does not take some goods");
      const short = found.some((line) => (line.left === undefined ? line.quantity : line.left) > 0);
      if (carried.length && short) noteParts.push("the holds took only part of it");
    }
    const note = noteParts.length ? noteParts.join("; ") : null;
    if (!carried.length) {
      const failed = { ...delivery, stage: "failed", note: note || "nothing to carry" };
      leaveHull(failed);
      close(corpID, failed, "failed");
      return;
    }
    const destination = officeByID(corpID, delivery.toOfficeID);
    const inbound = destination && source
      ? tripPlan(corpID, source.solarSystemID, destination.solarSystemID)
      : { ms: TRIP_BASE_MS, jumps: null };
    // Item 87: the flight is the truth when the mover flew; the danger trip
    // clock is the fallback. A null count is written too, so the outbound
    // leg's tripJumps never rides into the inbound row (FINAL-73 nit).
    const departure = arrivalOf({
      characterID: toPositiveInt(delivery.memberID, 0),
      kind: "center_haul_in",
      deliveryID: delivery.deliveryID,
      fromSystemID: source ? source.solarSystemID : 0,
      fromStationID: source ? source.stationID : 0,
      toSystemID: destination ? destination.solarSystemID : 0,
      toStationID: destination ? destination.stationID : 0,
      ownerID: refOf(delivery.deliveryID),
    }, now() + inbound.ms);
    save(corpID, { ...delivery, stage: "inbound", carried, moved: {}, m3, note,
      ...(departure.flightID ? { flightID: departure.flightID } : {}),
      ...(departure.flightStartedAtMs ? { flightStartedAtMs: departure.flightStartedAtMs } : {}),
      arriveAtMs: departure.arriveAtMs,
      ...(departure.flightID ? {} : { tripJumps: inbound.jumps }) });
  }

  function unload(corpID, delivery) {
    const destination = officeByID(corpID, delivery.toOfficeID);
    if (!destination) return; // the office was lost: wait for it or for the planner to cancel
    const source = officeByID(corpID, delivery.fromOfficeID);
    const moved = { ...(delivery.moved || {}) };
    const notesOut = [];
    let ambiguous = false;
    for (const line of delivery.carried || []) {
      if (moved[line.itemID]) continue;
      // The goods stayed in the source office during the trip: a stack that left
      // it (a player's own hangar, a fit, another delivery) is not pulled back.
      // One already in the destination office is a move a restart cut off.
      let item = null;
      try {
        item = listOfficeItem(line.itemID);
      } catch (error) {
        ambiguous = true;
        break;
      }
      const key = `haul:${corpID}:${delivery.deliveryID}:${line.itemID}`;
      const flagID = divisionFlag(corpID, delivery.kind, delivery.division || null);
      if (!item) {
        // Gone altogether: a move a restart cut off may have been stacked into
        // the destination (playerCorpHome.dropToHangar merges a whole stack
        // away). The same key answers from the drop's record if it was.
        let replay = null;
        try {
          replay = transferItem({ itemID: line.itemID, ownerID: corpID, locationID: destination.officeID, flagID, quantity: line.quantity, key });
        } catch (error) {
          replay = { success: false, ambiguous: true, errorMsg: error.message };
        }
        if (replay && replay.ambiguous) {
          ambiguous = true;
          break;
        }
        if (replay && replay.success === true) {
          moved[line.itemID] = true;
          save(corpID, { ...delivery, moved, ...(notesOut.length ? { note: [delivery.note, ...notesOut].filter(Boolean).join("; ") } : {}) });
          continue;
        }
      }
      if (!inOffice(corpID, source, item)) {
        if (!inOffice(corpID, destination, item)) notesOut.push(`item ${line.itemID} moved away, not carried`);
        moved[line.itemID] = true;
        save(corpID, { ...delivery, moved, ...(notesOut.length ? { note: [delivery.note, ...notesOut].filter(Boolean).join("; ") } : {}) });
        continue;
      }
      let result = null;
      try {
        result = transferItem({
          itemID: line.itemID, ownerID: corpID, locationID: destination.officeID, flagID,
          quantity: line.quantity, key,
        });
      } catch (error) {
        result = { success: false, ambiguous: true, errorMsg: error.message };
      }
      if (result && result.ambiguous) {
        ambiguous = true;
        break;
      }
      if (!result || result.success !== true) notesOut.push(`item ${line.itemID} not moved: ${(result && result.errorMsg) || "refused"}`);
      moved[line.itemID] = true;
      save(corpID, { ...delivery, moved, ...(notesOut.length ? { note: [delivery.note, ...notesOut].filter(Boolean).join("; ") } : {}) });
    }
    if (ambiguous) return; // the same key is tried again next pass
    const finished = { ...delivery, moved, stage: "done", doneAtMs: now(),
      ...(notesOut.length ? { note: [delivery.note, ...notesOut].filter(Boolean).join("; ") } : {}) };
    save(corpID, finished);
    // The pilot now lives at the destination, its hull with it, and goes back to its previous ship.
    if (relocateHauler) {
      let result = null;
      try {
        result = relocateHauler(delivery.memberID, destination.stationID, delivery.hullID);
      } catch (error) {
        result = { success: false, errorMsg: error.message };
      }
      if (result && result.success === false) warn(`member ${delivery.memberID} did not move to station ${destination.stationID}: ${result.errorMsg}`);
    }
    leaveHull(finished);
    statsHooks.recordHaul(corpID, delivery.memberID, { m3: delivery.m3 || 0, reward: 0, place: stationName(destination.stationID) });
    close(corpID, finished, "done", { m3: delivery.m3 || 0 });
  }

  // The one hull loss a killed delivery books under its own key: a replay
  // finds the member's lastLoss already carrying it. The haul's own hull by
  // itemID, never the member's active hull (a different ship when board() was
  // refused, FINAL-73c F5).
  function bookHullLoss(corpID, delivery, systemID = null) {
    const key = refOf(delivery.deliveryID);
    const characterID = toPositiveInt(delivery.memberID, 0);
    const already = lastLossOf && characterID ? lastLossOf(characterID) : null;
    if (!recordLoss || !characterID || (already && String(already.key || "") === key)) return;
    const haulHull = hullItemOf(corpID, delivery);
    if (haulHull.known && !haulHull.itemID) {
      warn(`corp=${corpID} member=${characterID} lost delivery ${delivery.deliveryID}: hull ${delivery.hullID || "?"} is not in its hangar; loss not booked`);
      return;
    }
    const lost = recordLoss({ characterID, corporationID: corpID,
      solarSystemID: toPositiveInt(systemID, 0) || toPositiveInt(delivery.lostSystemID, 0) || null, key,
      ...(haulHull.itemID ? { hullItemID: haulHull.itemID } : {}) });
    if (lost && lost.success === false && !HULL_ALREADY_GONE.has(lost.errorMsg)) {
      warn(`corp=${corpID} member=${characterID} lost delivery ${delivery.deliveryID} not booked: ${lost.errorMsg}`);
    }
  }

  // 73c: the drawn hull of a delivery on the road was destroyed
  // (playerCorpHaulPresence reports it with the trip's key). One durable marker
  // on the delivery's own record; advance below settles it as lost, and a
  // restart between the kill and the settle still finds it. The loss key is
  // the trip's own (`haul:<deliveryID>`). A PARKED trip (BC2 iv) books the
  // hull only and stays open; its goods are at the rally office, not in the
  // lost hull.
  function markLost(corporationID, deliveryRef, info = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const deliveryID = String(deliveryRef || "").replace(/^haul:/, "");
    const delivery = corpID && deliveryID ? read(pathOf(corpID, deliveryID)) : null;
    if (!delivery || !delivery.deliveryID) return { success: false, errorMsg: "CENTER_HAUL_NOT_FOUND" };
    if (delivery.lostAtMs) return { success: true, replayed: true };
    if (!ACTIVE_STAGES.includes(delivery.stage) || !delivery.memberID) return { success: false, errorMsg: "CENTER_HAUL_NOT_ACTIVE" };
    const systemID = toPositiveInt(info.systemID, 0) || null;
    // BC2(iv) (design, binding): a hull lost while its cargo is PARKED books
    // the hull loss only; the goods stay at the rally office and the trip is
    // NOT settled lost - it resumes and delivers once later (R2).
    const park = cargoParkOf(delivery.memberID, delivery.deliveryID);
    if (park) {
      if (delivery.hullLostAtMs) return { success: true, replayed: true };
      bookHullLoss(corpID, delivery, systemID);
      save(corpID, { ...delivery, hullLostAtMs: Number(info.atMs) || now(), ...(systemID ? { hullLostSystemID: systemID } : {}) });
      return { success: true, data: { key: refOf(delivery.deliveryID), parked: true } };
    }
    save(corpID, { ...delivery, lostAtMs: Number(info.atMs) || now(), lostSystemID: systemID });
    return { success: true, data: { key: refOf(delivery.deliveryID) } };
  }

  // 73c: ends a killed delivery through its own settle: one loss under the trip
  // key (PODDED/NO_SHIP = already booked, never a second record), the carried
  // goods consumed from the source office (they never left it; an outbound leg
  // carries nothing), then the usual close (log, record, ledger).
  function settleLost(corpID, delivery) {
    bookHullLoss(corpID, delivery);
    if (delivery.stage === "inbound" && Array.isArray(delivery.carried) && delivery.carried.length > 0) {
      const source = officeByID(corpID, delivery.fromOfficeID);
      for (const line of delivery.carried) {
        const itemID = toPositiveInt(line && line.itemID, 0);
        const quantity = toPositiveInt(line && line.quantity, 0);
        if (!itemID || !quantity) continue;
        let item = null;
        try { item = listOfficeItem(itemID); } catch (_) { item = null; }
        // Gone or no longer the corp's stack in the source office: nothing to lose.
        if (!item || !inOffice(corpID, source, item)) continue;
        if (!consumeItem) {
          warn(`corp=${corpID} delivery ${delivery.deliveryID}: lost goods ${itemID} not removed (no item sink)`);
          continue;
        }
        const taken = consumeItem(itemID, quantity);
        if (!taken || taken.success !== true) {
          warn(`corp=${corpID} delivery ${delivery.deliveryID}: lost goods ${itemID} not removed: ${(taken && taken.errorMsg) || "unknown"}`);
        }
      }
    }
    const failed = { ...delivery, stage: "failed",
      note: [delivery.note, `the haul was lost${delivery.lostSystemID ? ` in system ${delivery.lostSystemID}` : ""}`].filter(Boolean).join("; ") };
    leaveHull(failed);
    close(corpID, failed, "failed");
  }

  // Carries one delivery as far as the clock allows; each stage is saved first.
  function advance(corpID, delivery) {
    // v4 cargo park (coord contract): a parked trip is PAUSED before anything
    // else, including the 73c lost settle - its goods are at the rally office,
    // not in the lost hull. The park joins the record in the same save.
    const park = cargoParkOf(delivery.memberID, delivery.deliveryID);
    if (park) {
      const written = cargoParkWrite(delivery, park, now());
      if (written) save(corpID, written);
      return;
    }
    if (delivery.cargoPark) {
      resumePark(delivery.memberID, delivery.deliveryID, delivery.cargoPark);
      const { cargoPark, ...rest } = delivery;
      save(corpID, rest);
      delivery = rest;
    }
    // 73c: a hull reported lost ends the delivery through this settle, not its clock.
    if (delivery.lostAtMs) {
      settleLost(corpID, delivery);
      return;
    }
    let current = delivery;
    if (current.stage === "outbound") {
      if (now() < Number(current.arriveAtMs || 0)) return;
      current = { ...current, stage: "loading" };
      save(corpID, current);
    }
    if (current.stage === "loading") {
      load(corpID, current);
      return;
    }
    if (current.stage === "inbound") {
      if (now() < Number(current.arriveAtMs || 0)) return;
      if (!officeByID(corpID, current.toOfficeID)) return;
      current = { ...current, stage: "unloading" };
      save(corpID, current);
    }
    // A "done" record is one a restart caught between its last move and its close: finished the same way.
    if (current.stage === "unloading" || current.stage === "done") unload(corpID, current);
  }

  // One pass for a corp. Never throws.
  function tick(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return;
    try {
      for (const delivery of deliveries(corpID)) {
        if (!ACTIVE_STAGES.includes(delivery.stage)) continue;
        try {
          advance(corpID, delivery);
        } catch (error) {
          warn(`corp=${corpID} delivery ${delivery.deliveryID} stage failed: ${error.message}`);
        }
      }
      if (queue) publish(corpID);
      else assign(corpID);
    } catch (error) {
      warn(`corp=${corpID} delivery pass failed: ${error.message}`);
    }
  }

  // The corp's open deliveries (waiting or on the way), copies, for the
  // planner: their lines (`carried` once loaded) are claimed stock.
  function open(corporationID) {
    return deliveries(toPositiveInt(corporationID, 0)).filter((entry) => OPEN_STAGES.includes(entry.stage));
  }

  // What the biggest Hauler hull of the corp carries of these stacks (kind:
  // one of KINDS; stacks: [{ itemID, typeID, quantity }], in the order they
  // load): { full, lines: [{ itemID, typeID, quantity }], m3, haulers }. full
  // is true when the stacks fill that hull's holds (or more), so one trip is a full load; lines
  // are what it takes. A corp with no Hauler pilot (industrialist, Hauler sub,
  // a hull) gives haulers 0.
  function fullLoad(corporationID, kind, stacks) {
    const corpID = toPositiveInt(corporationID, 0);
    const found = (Array.isArray(stacks) ? stacks : [])
      .map((stack) => ({ itemID: toPositiveInt(stack && stack.itemID, 0), typeID: toPositiveInt(stack && stack.typeID, 0), quantity: toPositiveInt(stack && stack.quantity, 0) }))
      .filter((stack) => stack.itemID && stack.typeID && stack.quantity);
    let haulers = 0;
    let best = null;
    for (const member of readMembers(corpID) || []) {
      if (!countsAsHauler(member) || !Array.isArray(member.hulls) || !member.hulls.length) continue;
      haulers += 1;
      if (!found.length) continue;
      let result = null;
      try {
        result = holdProfile.shipFor(member.hulls, loadOf(kind, found), levelsOf(member));
      } catch (error) {
        warn(`corp=${corpID} member=${member.memberID} holds unreadable: ${error.message}`);
      }
      if (result && (!best || result.m3 > best.m3)) best = { ...result, levels: levelsOf(member) };
    }
    if (!best) return { full: false, lines: [], m3: 0, haulers };
    const rows = best.carried.filter((row) => holdProfile.accepts(row.typeID, row.flagID));
    const shared = distribute(kind, rows, found.map((stack) => ({ ...stack })));
    // Goods left behind make a full load only when an empty hold of that hull
    // could take them: a type no hold accepts, or a unit bigger than every
    // hold, is left by any hull and says nothing about room.
    const holds = best.left.length ? holdProfile.holdsOf(best.hull.typeID, best.levels) || [] : [];
    const crowdedOut = best.left.some((line) => {
      const volume = unitVolume(kind, typeOf(line.typeID));
      return holds.some((hold) => holdProfile.accepts(line.typeID, hold.flagID) && volume <= (Number(hold.m3) || 0) + 1e-9);
    });
    return {
      full: crowdedOut || (best.holdM3 > 0 && best.m3 + 1e-9 >= best.holdM3),
      lines: shared.carried.map((line) => ({ itemID: line.itemID, typeID: line.typeID, quantity: line.quantity })),
      m3: shared.m3,
      haulers,
    };
  }

  // The boarded hull of an active delivery (not given back or switched away from).
  function isFlying(corporationID, memberID, hullID) {
    const delivery = activeOf(toPositiveInt(corporationID, 0), toPositiveInt(memberID, 0));
    return Boolean(delivery && delivery.hullID && delivery.hullID === hullID);
  }

  function isHauling(corporationID, memberID) {
    return Boolean(activeOf(toPositiveInt(corporationID, 0), toPositiveInt(memberID, 0)));
  }

  // What a member is doing for the corp, for its idle-work note, or null.
  function describeMember(corporationID, memberID) {
    const delivery = activeOf(toPositiveInt(corporationID, 0), toPositiveInt(memberID, 0));
    const office = delivery ? officeByID(toPositiveInt(corporationID, 0), delivery.toOfficeID) : null;
    return delivery ? `hauling ${delivery.kind} to ${office ? stationName(office.stationID) : "an office"}` : null;
  }

  function minutes(ms) {
    return Math.max(0, Math.round(ms / 60000));
  }

  // For the Production page, kept short (MAX_LIST each).
  function describe(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const nowMs = now();
    const all = deliveries(corpID);
    const place = (officeID) => {
      const office = officeByID(corpID, officeID);
      return office ? stationName(office.stationID) : `office ${officeID}`;
    };
    // Why deliveries wait: this module's own notes, or on the queue what its
    // dispatcher gave as the reason in the last pass (the hold text only).
    const info = queue
      ? [...new Set(queue.describe(corpID).orders
        .filter((order) => order.type === "haul" && order.state === "open" && /^No free Hauler has a hold/.test(order.blockedBy || ""))
        .map((order) => order.blockedBy))]
      : [...(notes.get(corpID) || [])];
    for (const delivery of all) {
      if (delivery.stage === "inbound" && Number(delivery.arriveAtMs) <= nowMs && !officeByID(corpID, delivery.toOfficeID)) {
        info.push(`Delivery waiting: ${place(delivery.toOfficeID)} has no office`);
      }
    }
    return {
      waiting: all.filter((entry) => entry.stage === "waiting")
        .sort((a, b) => (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) || (Number(a.createdAtMs) - Number(b.createdAtMs)))
        .slice(0, MAX_LIST)
        .map((entry) => ({
          kind: entry.kind, from: place(entry.fromOfficeID), to: place(entry.toOfficeID), m3: Math.round(m3Of(entry.kind, entry.lines)),
          priority: entry.priority, reason: entry.reason, waitingMin: minutes(nowMs - Number(entry.createdAtMs)),
        })),
      active: all.filter((entry) => ACTIVE_STAGES.includes(entry.stage)).slice(0, MAX_LIST)
        .map((entry) => ({
          member: entry.memberID, kind: entry.kind, from: place(entry.fromOfficeID), to: place(entry.toOfficeID), stage: entry.stage,
          priority: entry.priority, reason: entry.reason,
          etaMin: entry.stage === "outbound" || entry.stage === "inbound" ? minutes(Number(entry.arriveAtMs) - nowMs) : 0,
        })),
      recent: ((read(`/deliveryLog/${corpID}`) || {}).lines || []).slice(0, MAX_LIST)
        .map((line) => ({ ...line, from: place(line.fromOfficeID), to: place(line.toOfficeID) })),
      info: info.slice(0, MAX_LIST),
    };
  }

  // The waits (created -> assigned, ms) of the deliveries assigned in the last
  // 24 hours and in the 24 hours before: { last: [ms], prev: [ms] }.
  function recentWaits(corpID, nowMs) {
    const entries = (read(`/deliveryWaits/${corpID}`) || {}).entries || [];
    const within = (from, to) => entries
      .filter((entry) => nowMs - Number(entry.assignedAtMs) >= from && nowMs - Number(entry.assignedAtMs) < to)
      .map((entry) => Math.max(0, Number(entry.assignedAtMs) - Number(entry.createdAtMs)));
    return { last: within(0, DAY_MS), prev: within(DAY_MS, 2 * DAY_MS) };
  }

  // How long deliveries waited for a Hauler, so the planner can spot a bottleneck.
  function waitStats(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const nowMs = now();
    const sum = (waits) => ({ count: waits.length, avgWaitMs: waits.length ? Math.round(waits.reduce((a, b) => a + b, 0) / waits.length) : 0, maxWaitMs: waits.length ? Math.max(...waits) : 0 });
    const { last, prev } = recentWaits(corpID, nowMs);
    const waiting = deliveries(corpID).filter((entry) => entry.stage === "waiting");
    return {
      last24h: sum(last),
      prev24h: sum(prev),
      waitingNow: waiting.length,
      oldestWaitingMs: waiting.length ? Math.max(...waiting.map((entry) => nowMs - Number(entry.createdAtMs))) : 0,
    };
  }

  function medianOf(values) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  // Step 8b: the median wait (created -> assigned) of the deliveries assigned
  // in the last 24 hours and in the 24 hours before: { last: { count,
  // medianMs }, prev: { count, medianMs } }.
  function waitMedians(corporationID) {
    const { last, prev } = recentWaits(toPositiveInt(corporationID, 0), now());
    return { last: { count: last.length, medianMs: medianOf(last) }, prev: { count: prev.length, medianMs: medianOf(prev) } };
  }

  // Cancels a delivery that has not started unloading; the pilot goes back to its ship.
  function cancel(corporationID, deliveryID) {
    const corpID = toPositiveInt(corporationID, 0);
    const delivery = deliveries(corpID).find((entry) => entry.deliveryID === String(deliveryID));
    if (!delivery) return { success: false, errorMsg: "CENTER_HAUL_NOT_FOUND" };
    if (delivery.stage === "unloading" || Object.keys(delivery.moved || {}).length) return { success: false, errorMsg: "CENTER_HAUL_UNLOADING" };
    if (delivery.memberID) leaveHull(delivery);
    repo.remove(table, pathOf(corpID, delivery.deliveryID));
    if (delivery.memberID) ledger.release(corpID, delivery.memberID, refOf(delivery.deliveryID));
    return { success: true };
  }

  // The Haulers the active deliveries hold, for the ledger's reconcile.
  function active(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    return deliveries(corpID).filter((entry) => entry.memberID && ACTIVE_STAGES.includes(entry.stage)).map((entry) => ({
      memberID: toPositiveInt(entry.memberID, 0), kind: "haul", ref: refOf(entry.deliveryID), label: `Hauling ${entry.kind}`,
    }));
  }

  // b34 hauling in view: the legs on the road (outbound to the source office,
  // inbound to the destination), read-only. The saved arrival is the clock.
  function trips(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const out = [];
    for (const delivery of deliveries(corpID)) {
      if (!delivery.memberID || delivery.lostAtMs || (delivery.stage !== "outbound" && delivery.stage !== "inbound")) continue;
      const source = officeByID(corpID, delivery.fromOfficeID);
      const destination = officeByID(corpID, delivery.toOfficeID);
      const arriveAtMs = Number(delivery.arriveAtMs) || 0;
      let fromSystemID = 0;
      let toSystemID = 0;
      if (delivery.stage === "outbound") {
        fromSystemID = toPositiveInt(systemOf(delivery.fromStationID), 0);
        toSystemID = toPositiveInt(source && source.solarSystemID, 0);
      } else {
        fromSystemID = toPositiveInt(source && source.solarSystemID, 0);
        toSystemID = toPositiveInt(destination && destination.solarSystemID, 0);
      }
      if (!fromSystemID || !toSystemID) continue;
      out.push({
        key: refOf(delivery.deliveryID), kind: "haul", corporationID: corpID, characterID: toPositiveInt(delivery.memberID, 0),
        hullID: delivery.hullID || null, hullTypeID: toPositiveInt(delivery.hullTypeID, 0),
        fromSystemID, toSystemID,
        // Item 87: a flown leg started when its flight did; old records
        // back-compute it from the recorded trip clock.
        startedAtMs: toPositiveInt(delivery.flightStartedAtMs, 0) || arriveAtMs - tripMs(fromSystemID, toSystemID, delivery.tripJumps), arriveAtMs,
      });
    }
    return out;
  }

  ledger.registerSource("centerHauls", active, ["haul"]);

  return Object.freeze({ active, cancel, create, describe, describeMember, extend, fullLoad, isFlying, isHauling, markLost, m3Of, open, tick, trips, waitMedians, waitStats });
}

module.exports = { ACTIVE_STAGES, KINDS, OPEN_STAGES, PRIORITIES, createCenterHauls, kindOf };
