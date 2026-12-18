"use strict";

// Ammo members burn, and the stock the corp keeps of it (step 2 build plan,
// phase 5; chosen 2026-11-09: "draw a load per window").
//
// Each idle ratting window a member settles burns one load of its hull's
// charges: the charges of its rung's "[Auto Corp]" fit, one load per ship
// (lib/planner/stockpile fitLines). The load is drawn from the HQ office's
// Consumables division, as far as the stock goes; a window short of ammo
// still happens (it is rolled, not flown). Use is recorded whether or not it
// was drawn, and the corp's ammo target per type is the last seven days of
// use: the planner keeps that much on hand (planningRuntime's ammo goal), so
// industrialists build it.
//
// The draw is planned and saved first (stack itemIDs and quantities), keyed
// by the window, then each stack is taken with raw's
// consumeInventoryItemQuantityIdempotent under a key of its own: a window
// seen again after a restart replays the same draws, never new ones.
//
// Fleet ops and roams draw too (onFight): each attendee whose fleet role has
// guns (dps, tackle) and whose fit carries charges takes one load per unit of
// fighting, keyed by op, unit and member, where the unit is a 20 minute slot
// of a fleet op's running time or a roam stop.
//
// Step 8b: each event also records the member's base station (stationID, the
// HQ when unknown; an old event with none counts as the HQ) and the load is
// drawn from the corp office at that station, then from the HQ office for what
// it lacks. targetsByStation() is the seven days of use per base; targets()
// stays the corp total, which the planner keeps at the hub.
//
// Stored per corp at /ammoUse/<corpID>: { events: { [windowKey]: { atMs,
// stationID, lines: [{ typeID, quantity }], draws: [{ itemID, typeID,
// quantity, locationID, flagID }], acceptedDrawIndexes, done, short } } }.
// Only acknowledged inventory debits enter acceptedDrawIndexes. A legacy done
// row can have a plan and shortage flag without its actual withdrawals.
//
// Step 3c (corp economy, docs/changelog/lu-corp-member-ships.md): the member
// buys the ammo the corp delivered for its windows. The saved event is the
// pin: a new window event has charge: true and its characterID; once its draws
// are confirmed, deps.onDrawn(corpID, key, characterID, usedLines, atMs) buys the
// confirmed lines for the member under buy:ammo:<corpID>:<eventKey>
// (playerCorpPurchases buySupplies), and the event is then charged: true. A
// done event with charge and no charged is charged again (the same key, so
// once); one from before 3c has no charge and is never charged. onDrawn
// answers false (or throws) to be tried again; true or nothing settles it.
// usage() (the planner reads it all the time) retries a refused charge at most
// every RETRY_CHARGE_MS per event, and keeps such an event up to 30 days; the
// draw's atMs goes with the buy, so a retry whose key the member's wallet has
// forgotten is settled uncharged, never charged twice.
// Fleet op and roam draws (onFight) are not charged: profit-share ops already
// take the ammo burned off the gross before the shares are paid.

const { fitLines } = require("../planner/stockpile");
const { isDeepStrictEqual } = require("node:util");

const WINDOW_MS = 7 * 24 * 3600 * 1000;
// An event whose charge keeps being refused is kept this long, then dropped.
const UNCHARGED_KEEP_MS = 30 * 24 * 3600 * 1000;
// usage() is read by the planner all the time: a refused charge is tried
// again from there at most this often per event.
const RETRY_CHARGE_MS = 10 * 60 * 1000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function encodeKey(key) {
  return encodeURIComponent(String(key)).replace(/\./g, "%2E");
}

function listOf(byType) {
  return [...byType].sort((a, b) => a[0] - b[0]).map(([typeID, quantity]) => ({ typeID, quantity }));
}

function quantityOf(item) {
  return Number(item.singleton) === 1 ? 0 : toPositiveInt(item.stacksize !== undefined ? item.stacksize : item.quantity, 0);
}

function confirmedDraws(event) {
  const { draws, acceptedDrawIndexes } = event;
  if (!Array.isArray(draws)) return null;
  if (!draws.length) return [];
  if (!Array.isArray(acceptedDrawIndexes) || !acceptedDrawIndexes.every((index, position) =>
    Number.isInteger(index) && index >= 0 && index < draws.length &&
    (position === 0 || index > acceptedDrawIndexes[position - 1]))) return null;
  return acceptedDrawIndexes.map(index => draws[index]);
}

function createAmmoUse(deps = {}) {
  const { rungOf, listConsumableStacks, itemStore } = deps;
  for (const [name, value] of Object.entries({ rungOf, listConsumableStacks, itemStore })) {
    if (typeof value !== "function") throw new TypeError(`createAmmoUse requires ${name}`);
  }
  // Step 8b: (member) -> the station ID of the member's base, or 0; and
  // (corpID) -> the HQ station ID, or 0. Without them everything is the HQ's.
  const baseStationOf = typeof deps.baseStationOf === "function" ? deps.baseStationOf : () => 0;
  const hqStationOf = typeof deps.hqStationOf === "function" ? deps.hqStationOf : () => 0;
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // Step 3c: (corpID, key, characterID, lines) -> false to be tried again.
  const onDrawn = typeof deps.onDrawn === "function" ? deps.onDrawn : null;
  const memory = new Map();
  // "<corpID>:<eventKey>" -> when usage() last tried its refused charge; an
  // entry leaves once the event is settled or dropped.
  const chargeTried = new Map();
  // X1-b (port 261126.2, bounded game-thread fences): (-> ms) the shared #430 wait budget for each draw's items fence; without it the fence is the full one.
  // A draw whose fence is still pending (or ambiguous) is NOT done: the event stays done:false, its key joins this in-memory 'unfinished' set, and the next
  // onWindow / onFight of the corp finishes up to 4 of them through the same receipt keys (a draw is never taken twice; after a restart the set is empty and
  // the key's own replay finishes the event). The corp keeps the ammo until the draw is durable; nothing is created.
  const syncWaitMs = typeof deps.syncWaitMs === "function" ? deps.syncWaitMs : () => undefined;
  const unfinished = new Map();
  const FINISH_PER_CALL = 4;

  function warn(message) {
    if (log) log.warn(`[ammo] ${message}`);
  }

  function readEvents(corpID) {
    if (!repo) return { ...(memory.get(corpID) || {}) };
    try {
      const result = repo.read(table, `/ammoUse/${corpID}`);
      const data = result && result.success && result.data && typeof result.data === "object" ? result.data : {};
      return { ...data };
    } catch (error) {
      warn(`use unreadable corp=${corpID}: ${error.message}`);
      return {};
    }
  }

  // One saved event, or null.
  function readEvent(corpID, key) {
    if (!repo) return (memory.get(corpID) || {})[encodeKey(key)] || null;
    const result = repo.read(table, `/ammoUse/${corpID}/${encodeKey(key)}`);
    if (result?.success) return result.data || null;
    if (["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"].includes(result?.errorMsg)) return null;
    throw new Error(result?.errorMsg || "AMMO_PLAN_READ_FAILED");
  }

  function writeEvent(corpID, key, event) {
    if (!repo) {
      const events = { ...(memory.get(corpID) || {}) };
      if (event) events[encodeKey(key)] = event;
      else delete events[encodeKey(key)];
      memory.set(corpID, events);
      return true;
    }
    try {
      const path = `/ammoUse/${corpID}/${encodeKey(key)}`;
      const result = event ? repo.write(table, path, event) : repo.remove(table, path);
      return !(result && result.success === false);
    } catch (error) {
      warn(`use not saved corp=${corpID}: ${error.message}`);
      return false;
    }
  }

  // One load of the hull's charges: [{ typeID, quantity }].
  function loadOf(member, shipTypeID) {
    const rung = rungOf(member, toPositiveInt(shipTypeID, 0));
    if (!rung || !rung.fit || rung.closed) return [];
    return fitLines(rung).charges;
  }

  // The stacks to draw from: the Consumables division of the corp's office at
  // stationID, or of the HQ office when stationID is 0.
  function drawsFor(corpID, lines, stationID = 0) {
    const stacks = (listConsumableStacks(corpID, stationID) || [])
      .filter((item) => toPositiveInt(item.ownerID, corpID) === corpID && quantityOf(item) > 0)
      .sort((a, b) => toPositiveInt(a.itemID, 0) - toPositiveInt(b.itemID, 0));
    const draws = [];
    for (const line of lines) {
      let left = line.quantity;
      for (const item of stacks) {
        if (!(left > 0)) break;
        if (toPositiveInt(item.typeID, 0) !== line.typeID) continue;
        const quantity = Math.min(left, quantityOf(item));
        const { locationID, flagID } = item;
        draws.push({ itemID: item.itemID, typeID: line.typeID, quantity,
          ...(locationID !== undefined && flagID !== undefined ? { locationID, flagID } : {}) });
        left -= quantity;
      }
    }
    return draws;
  }

  // What one load takes: at the base office, then the HQ office for what is
  // left of each line.
  function drawsAt(corpID, lines, stationID, hqStationID) {
    const draws = drawsFor(corpID, lines, stationID && stationID !== hqStationID ? stationID : 0);
    if (!stationID || stationID === hqStationID) return draws;
    const left = lines
      .map((line) => ({ ...line, quantity: line.quantity - draws.filter((draw) => draw.typeID === line.typeID).reduce((sum, draw) => sum + draw.quantity, 0) }))
      .filter((line) => line.quantity > 0);
    return left.length ? [...draws, ...drawsFor(corpID, left, 0)] : draws;
  }

  // A settled event includes only confirmed debits. A refusal with an unknown
  // outcome keeps the original plan pending under the same inventory keys.
  function settleDraws(corpID, key, event) {
    const wait = syncWaitMs();
    const fence = Number.isFinite(wait) ? { syncWaitMs: wait, caller: "playerCorp.ammo" } : {};
    // A durable debit must always have its original stack plan available
    // after a restart, including when an earlier plan write was only cached.
    if (event.draws.length && typeof repo?.flushTableSync === "function") {
      const path = `/ammoUse/${corpID}/${encodeKey(key)}`;
      if (!repo.flushTableSync(table, { ...fence, caller: "playerCorp.ammoPlan", onlyPaths: [path] })?.success) return null;
    }
    const stock = itemStore();
    let legacyStacks = null;
    let short = event.short === true;
    const acceptedDrawIndexes = [];
    for (const [index, draw] of event.draws.entries()) {
      const receiptKey = `dcammo:${corpID}:${key}:${draw.itemID}`.replace(/\//g, "_");
      const fingerprint = { operation: "dynamic-corp-ammo-use", corporationID: corpID, itemID: draw.itemID, quantity: draw.quantity };
      const readReceipt = () => stock.getIdempotentGrantReceipt?.(receiptKey, { ...fence, reconcileWriteRefusal: true });
      // Old pending plans named a stack without recording its office/flag.
      // Require that exact stack to still be in eligible corp consumables.
      let item;
      if (draw.locationID !== undefined && draw.flagID !== undefined) {
        item = stock.findItemById(draw.itemID);
        if (item?.locationID !== draw.locationID || item?.flagID !== draw.flagID) item = null;
      } else {
        if (!legacyStacks) {
          const base = Number(event.stationID) || 0;
          const stacks = listConsumableStacks(corpID, 0) || [];
          const all = base && base !== Number(hqStationOf(corpID))
            ? [...stacks, ...(listConsumableStacks(corpID, base) || [])] : stacks;
          legacyStacks = new Map(all.map(row => [row.itemID, row]));
        }
        item = legacyStacks.get(draw.itemID);
      }
      if (!item || Number(item.ownerID) !== corpID || Number(item.typeID) !== draw.typeID || Number(item.singleton) === 1) {
        // A missing stack may already have been entirely consumed. Check the
        // existing owner receipt before reporting it as unavailable.
        const prior = readReceipt();
        if (prior?.found) {
          if (!(prior.success && prior.durable && prior.data?.operation === "consume-inventory-item-quantity" &&
              isDeepStrictEqual(prior.data.fingerprint, fingerprint))) return null;
          acceptedDrawIndexes.push(index);
          continue;
        }
        if (prior && !prior.success) return null;
        warn(`corp=${corpID} ${draw.quantity} of item ${draw.itemID} not drawn: stock unavailable`);
        short = true;
        continue;
      }
      const taken = stock.consumeInventoryItemQuantityIdempotent(draw.itemID, draw.quantity, { receiptKey, fingerprint, ...fence });
      if (taken?.success && taken.durable !== false && !taken.pending) {
        acceptedDrawIndexes.push(index);
        continue;
      }
      if (!taken || taken.ambiguous || taken.pending ||
          !["ITEM_NOT_FOUND", "INSUFFICIENT_ITEMS"].includes(taken.errorMsg)) {
        if (taken?.errorMsg === "IDEMPOTENT_INVENTORY_WRITE_OUTCOME_AMBIGUOUS" ||
            taken?.errorMsg === "IDEMPOTENT_GRANT_WRITE_OUTCOME_AMBIGUOUS") {
          readReceipt();
        }
        return null;
      }
      warn(`corp=${corpID} ${draw.quantity} of item ${draw.itemID} not drawn: ${taken.errorMsg}`);
      short = true;
    }
    const done = { ...event, done: true, short, acceptedDrawIndexes };
    return writeEvent(corpID, key, done) ? done : null;
  }

  function take(corpID, key, event) {
    const done = settleDraws(corpID, key, event);
    const waiting = unfinished.get(corpID);
    if (done) {
      waiting?.delete(key);
      if (waiting?.size === 0) unfinished.delete(corpID);
    } else if (waiting) {
      waiting.add(key);
    } else {
      unfinished.set(corpID, new Set([key]));
    }
    return done;
  }

  // Buys a done, charging event's confirmed draws for its member, once per
  // key. Returns whether the event is settled (charged, or nothing to charge).
  function charge(corpID, key, event) {
    if (!onDrawn || !event || !event.done || !event.charge || event.charged) return true;
    const used = confirmedDraws(event) || [];
    const totals = new Map();
    for (const draw of used) totals.set(draw.typeID, (totals.get(draw.typeID) || 0) + toPositiveInt(draw.quantity, 0));
    const lines = listOf(totals);
    let settled = true;
    if (lines.length) {
      try {
        settled = onDrawn(corpID, `buy:ammo:${corpID}:${key}`, toPositiveInt(event.characterID, 0), lines, Number(event.atMs) || 0) !== false;
      } catch (error) {
        warn(`corp=${corpID} ${key} not charged: ${error.message}`);
        settled = false;
      }
    }
    if (settled) writeEvent(corpID, key, { ...event, charged: true });
    return settled;
  }

  // Finish at most four pending events on a corp's next call. The event's own
  // replay still works after a restart clears the in-memory set.
  function finishUnfinished(corpID, replayingKey) {
    const waiting = unfinished.get(corpID);
    if (!waiting) return;
    for (const key of [...waiting].slice(0, FINISH_PER_CALL)) {
      if (key === replayingKey) continue;
      let event;
      try { event = readEvent(corpID, key); }
      catch (error) {
        warn(`use unreadable corp=${corpID}: ${error.message}`);
        break;
      }
      if (!event || event.done) { waiting.delete(key); continue; }
      const done = take(corpID, key, event);
      if (!done) break;
      charge(corpID, key, done);
    }
    if (!waiting.size) unfinished.delete(corpID);
  }

  // One load under one key: planned and saved, then taken. Returns
  // { drawn, short, used }: newly drawn units, shortage, and the exact
  // confirmed draws for this key. Replays return the same used stacks.
  // drawn is null while confirmation is pending. A key seen again
  // (a replayed window or chunk) finishes an unfinished draw and reports the
  // saved result, never drawing more.
  // charged: a window's load, which the member buys (step 3c); { characterID }.
  function drawLoad(corpID, key, member, shipTypeID, atMs, replayOnly = false, charged = null) {
    let known;
    try {
      known = readEvent(corpID, key);
    } catch (error) {
      warn(`use unreadable corp=${corpID}: ${error.message}`);
      return { drawn: null };
    }
    if (known) {
      const done = known.done ? known : take(corpID, key, known);
      if (done) charge(corpID, key, done);
      return done ? { drawn: 0, short: done.short === true, used: confirmedDraws(done) } : { drawn: null };
    }
    if (replayOnly) return { drawn: 0, noLoad: true };
    const lines = loadOf(member, shipTypeID);
    if (!lines.length) return { drawn: 0, short: false, noLoad: true };
    const hqStationID = toPositiveInt(hqStationOf(corpID), 0);
    const stationID = toPositiveInt(baseStationOf(member), 0) || hqStationID;
    const draws = drawsAt(corpID, lines, stationID, hqStationID);
    const drawn = draws.reduce((sum, draw) => sum + draw.quantity, 0);
    const wanted = lines.reduce((sum, line) => sum + line.quantity, 0);
    const buyer = charged ? toPositiveInt(charged.characterID, 0) || toPositiveInt(member && member.characterID, 0) : 0;
    const event = { atMs: Number(atMs) || now(), stationID, lines, draws, done: false, short: drawn < wanted,
      ...(buyer ? { characterID: buyer, charge: true } : {}) };
    const done = writeEvent(corpID, key, event) ? take(corpID, key, event) : null;
    if (!done) return { drawn: null };
    charge(corpID, key, done);
    const used = confirmedDraws(done);
    return { drawn: used.reduce((sum, draw) => sum + draw.quantity, 0), short: done.short, used };
  }

  // A settled idle window: { corporationID, characterID, key, activity,
  // shipTypeID, windowEndMs }, with the member record. Only ratting burns.
  function onWindow(window = {}, member = null) {
    if (window.activity !== "ratting" || !member) return 0;
    const corpID = toPositiveInt(window.corporationID, 0);
    const key = String(window.key || "");
    if (!corpID || !key) return 0;
    finishUnfinished(corpID, key);
    return drawLoad(corpID, key, member, window.shipTypeID, window.windowEndMs, false, { characterID: window.characterID }).drawn;
  }

  // A fleet op or roam fighting: one load for each attendee in `attendees`
  // ([{ characterID, shipTypeID, member }], the ones whose fleet role has
  // guns), under the key op + unit (a chunk or a stop) + member. The caller
  // names the unit, so a replayed chunk draws nothing more. Returns
  // loads and missing count the loads requested and the loads stock could not
  // fill. Report actual rounds only once all debits are confirmed. Legacy
  // completed loads without exact inventory evidence remain unverified.
  function onFight({ corporationID, opID, unit, attendees = [], atMs = 0, replayOnly = false } = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !opID || !unit) return { loads: 0, missing: 0, roundsByType: {} };
    finishUnfinished(corpID);
    let loads = 0;
    let missing = 0;
    let unverifiedLoads = 0;
    let pending = false;
    const rounds = new Map();
    const settledCharacterIDs = [];
    const ordered = [...attendees].sort((left, right) => toPositiveInt(left.characterID, 0) - toPositiveInt(right.characterID, 0));
    for (const attendee of ordered) {
      if (!attendee || (!attendee.member && !replayOnly)) continue;
      const key = `op:${opID}:${unit}:${attendee.characterID}`;
      const result = drawLoad(corpID, key, attendee.member, attendee.shipTypeID, atMs, replayOnly);
      if (result.drawn === null) {
        pending = true;
        continue;
      }
      if (result.noLoad) continue;
      loads += 1;
      if (replayOnly) settledCharacterIDs.push(attendee.characterID);
      if (result.short) missing += 1;
      if (!result.used) {
        unverifiedLoads += 1;
        continue;
      }
      for (const { typeID, quantity } of result.used) rounds.set(typeID, (rounds.get(typeID) || 0) + quantity);
    }
    if (pending) return { loads, missing, pending };
    return { loads, missing, roundsByType: Object.fromEntries(rounds),
      ...(unverifiedLoads ? { unverifiedLoads } : {}), ...(replayOnly ? { settledCharacterIDs } : {}) };
  }

  // The last seven days of use, by base station and type; older events are
  // dropped. Map stationID -> Map typeID -> quantity. An event with no station
  // (before step 8b) counts as the HQ's.
  function usage(corpID) {
    const cutoff = now() - WINDOW_MS;
    const hqStationID = toPositiveInt(hqStationOf(corpID), 0);
    const byStation = new Map();
    for (const [encoded, event] of Object.entries(readEvents(corpID))) {
      // A refused charge is tried again here (the buy dedupes on its key), at
      // most every RETRY_CHARGE_MS per event.
      const eventKey = decodeURIComponent(encoded);
      const open = Boolean(event && event.done && event.charge && !event.charged);
      const triedKey = `${corpID}:${eventKey}`;
      let settled = !open;
      if (open && !(now() - (chargeTried.get(triedKey) || -Infinity) < RETRY_CHARGE_MS)) {
        chargeTried.set(triedKey, now());
        settled = charge(corpID, eventKey, event);
      }
      if (settled) chargeTried.delete(triedKey);
      if (!event || !(Number(event.atMs) >= cutoff)) {
        if (event && event.done && (settled || !(Number(event.atMs) >= now() - UNCHARGED_KEEP_MS))) {
          writeEvent(corpID, eventKey, null);
          chargeTried.delete(triedKey);
        }
        continue;
      }
      const stationID = toPositiveInt(event.stationID, 0) || hqStationID;
      const byType = byStation.get(stationID) || new Map();
      for (const line of event.lines || []) {
        const typeID = toPositiveInt(line.typeID, 0);
        if (typeID) byType.set(typeID, (byType.get(typeID) || 0) + toPositiveInt(line.quantity, 0));
      }
      byStation.set(stationID, byType);
    }
    return byStation;
  }

  // The corp's ammo target: the last seven days of use, by type, in typeID
  // order, over every base (the planner keeps it all at the HQ).
  function targets(corporationID) {
    const total = new Map();
    for (const byType of usage(toPositiveInt(corporationID, 0)).values()) {
      for (const [typeID, quantity] of byType) total.set(typeID, (total.get(typeID) || 0) + quantity);
    }
    return listOf(total);
  }

  // The stacks a load planned and has not yet drawn (a restart between plan
  // and take): a drop's Stack All leaves them be.
  function claimedItemIDs(corporationID) {
    const ids = new Set();
    for (const event of Object.values(readEvents(toPositiveInt(corporationID, 0)))) {
      if (!event || event.done) continue;
      for (const draw of event.draws || []) if (toPositiveInt(draw && draw.itemID, 0)) ids.add(toPositiveInt(draw.itemID, 0));
    }
    return ids;
  }

  // { [stationID]: [{ typeID, quantity }] }: the last seven days per base.
  function targetsByStation(corporationID) {
    const result = {};
    for (const [stationID, byType] of usage(toPositiveInt(corporationID, 0))) result[stationID] = listOf(byType);
    return result;
  }

  return Object.freeze({ claimedItemIDs, loadOf, onFight, onWindow, targets, targetsByStation });
}

module.exports = { AMMO_WINDOW_MS: WINDOW_MS, RETRY_CHARGE_MS, createAmmoUse };
