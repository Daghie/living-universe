"use strict";

const statsHooks = require("../stats/statsHooks");
const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("../jobs/couriers");
const { mergeGoods, PICKUP_EVERY_MS } = require("./colonies");
const { createMemberLedger } = require("../members/memberLedger");

// The two-day pickup (PI phase 4, off grid): a PI pilot takes its PI ship to a
// colony two days after the last pickup (sooner once the colony's storage
// is full, but not within a day of the last one; lib/pi/colonies
// nextPickupAt) and brings the goods home. Nothing is
// in space: the trip is timed like a courier trip (TRIP_BASE_MS plus
// TRIP_PER_JUMP_MS a jump each way) plus two minutes at the planet. Shaped on
// lib/jobs/centerHauls: every trip is a record saved BEFORE each stage is acted
// on, so a restart resumes and never pays or grants twice (wallet and grant
// keys carry the trip).
//
//   outbound   the pilot boarded the PI ship; a factory colony's inputs were
//              claimed from the base office's Industry division (consumed
//              under keys, saved first)
//   atPlanet   the goods are fixed (the colony's carry and what it made
//              until its storage filled, as much as the ship's hold takes;
//              the rest is saved on the trip as `left`) with the customs tax;
//              the tax is charged (import 96 on the inputs, export 97 on the
//              goods), the colony's lastPickupAt moves on and `left` stays
//              stored there as its carry (recordPickup, once per trip)
//   inbound    flying home
//   unloading  the goods are granted to the base office's Industry division,
//              keyed pi:<corp>:<trip>:<type>
//   failing    the trip is given up (the pilot could not pay): the claimed
//              inputs go back to the office, the colony tries again in a day
//   done / failed  the record leaves; a line stays in the log
//
// A colony rests (no trip, no change of it paid; one line of the notes names
// them) while its system is under the PI ship's security floor
// (deps.belowFloor) or cannot be reached, or its member is no PI pilot; one
// merely outside its pilot's work area is picked up as any other.
//
// A ship whose hold takes not one unit of what the colony stores does not
// fly (a note says so): the colony stays full and stalled until a bigger
// ship stands at the pilot's base.
//
// The first trip to a picked planet pays the colony's setup fee (before the
// pilot leaves, so a pilot without the ISK does not fly for nothing); that trip
// builds the colony and carries nothing home.
//
// A player in the planet's system as the pilot arrives (phase 6): with a flight
// (deps.flight, lib/pi/piFlight) the trip is flown for real instead of atPlanet:
//   onGrid     the PI ship spawns at the planet's customs office and waits the
//              load time (AT_PLANET_MS, as off grid). Then it settles exactly
//              as off grid (settle(): same goods, same tax and keys, same
//              lastPickupAt), takes about half its goods as cargo (what its
//              wreck would hold), warps out and is removed; then inbound and
//              unloading as off grid. grid.state: spawning, waiting, warping,
//              lost (saved before each). A ship killed in space books its loss
//              and wreck claim (lib/salvage/hullLoss, as op hulls), what it
//              carried is lost (the tax already paid stays paid) and the record
//              leaves as "lost". A ship gone without a wreck, one that never
//              spawned (MAX_SPAWN_TRIES), or a server restart while it was in
//              space (it is transient) is not a loss: the trip goes on off grid.
// Without a flight a trip does not start, and a pilot at the edge of the
// system waits, while a player is there (phase 4).
//
// The customs tax is the planet's customs office rate (eve.js's own, through
// lib/pi/piEveJs): charged to the pilot through eve.js's wallet; if our corp
// owns the office the same amount is credited to its master wallet, otherwise
// it is an ISK sink (as for a player on the same office).
//
// Records: /piPickups/<corp>/<tripID>, the last trips at /piPickupLog/<corp>.
//
// The pilot is held in the member ledger (lib/members/memberLedger, kind "pi",
// ref "pi:<characterID>:<planetID>") from before the setup fee is paid until
// the trip closes; only a pilot the ledger calls free starts a pickup.
//
// On the work queue (lib/jobs/workQueue, work queue step 3): given deps.queue
// this module registers a "pi" consumer and its tick only advances the trips
// and publishes the due colonies as orders (pi:<characterID>:<planetID>,
// priority high, for the colony's own pilot); the corp pass (lib/jobs/
// industryWorker, work queue step 5) then runs the queue's one dispatcher for
// every type, and afterDispatch pays the colony changes, so a due pickup still
// starts before its change is paid (paying moves the accrual start). The
// dispatcher takes the ledger hold before start, so the claim still comes
// before the setup fee; start itself takes this module's per-corp guard, so
// the on-grid flights pass never runs while a pickup starts. Without a queue,
// tick hands the pickups out itself (the same fit and start code) and pays the
// changes.

const DAY_MS = 24 * 60 * 60 * 1000;
const AT_PLANET_MS = 2 * 60 * 1000;
const RETRY_MS = DAY_MS;
const MAX_LOG = 30;
const MAX_ATTEMPTS = 30;
const MAX_LIST = 10;
// On grid: the hull's warp out before it is removed, and spawn tries before the trip flies home off grid.
const WARP_OUT_MS = 20 * 1000;
const MAX_SPAWN_TRIES = 5;
// On grid: a tax not settled is tried again this much later (the 5 second
// pass would spend MAX_ATTEMPTS in minutes); a ship the server will not remove
// is tried again for this long; a ship whose state cannot be read, this many passes.
const GRID_RETRY_MS = 60 * 1000;
const REMOVE_GRACE_MS = 2 * 60 * 1000;
const MAX_UNKNOWN = 12;
const ACTIVE_STAGES = Object.freeze(["outbound", "atPlanet", "onGrid", "inbound", "unloading", "failing"]);

// What a lost hull leaves in its wreck: about half of each line it carried.
function halfOf(lines) {
  return (lines || []).map((line) => ({ typeID: line.typeID, quantity: Math.floor((Number(line.quantity) || 0) / 2) }))
    .filter((line) => line.quantity > 0);
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function noFunds(errorMsg) {
  return /INSUFFICIENT|NOT_ENOUGH|NO_FUNDS/i.test(String(errorMsg || ""));
}

function createPiPickups(deps = {}) {
  const { colonies, eveJs, repo, table, readMembers } = deps;
  for (const [name, value] of Object.entries({ colonies, eveJs, repo, table, readMembers })) {
    if (!value) throw new TypeError(`createPiPickups requires ${name}`);
  }
  // (corporationID, member) -> the PI ship { hullID, typeID } standing at the pilot's base, or null.
  const piShipOf = typeof deps.piShipOf === "function" ? deps.piShipOf : () => null;
  // (member, hull) -> { m3, special } the ship's PI hold (else its cargo, special false), or null.
  const holdOf = typeof deps.holdOf === "function" ? deps.holdOf : () => null;
  // (characterID) -> the pilot's wallet balance in ISK, or null when unknown. A pilot who cannot
  // pay both taxes gives the trip up before paying either, so a retry never pays the import tax twice.
  const balanceOf = typeof deps.balanceOf === "function" ? deps.balanceOf : null;
  const volumeOf = typeof deps.volumeOf === "function" ? deps.volumeOf : () => 0;
  const jumps = typeof deps.jumps === "function" ? deps.jumps : () => 0;
  const systemOf = typeof deps.systemOf === "function" ? deps.systemOf : () => 0;
  const playerPresent = typeof deps.playerPresent === "function" ? deps.playerPresent : () => false;
  // (corporationID, systemID) -> whether the system is under the PI ship's security floor.
  const belowFloor = typeof deps.belowFloor === "function" ? deps.belowFloor : () => false;
  // (corporationID, stationID, typeID) -> [{ itemID, typeID, quantity }] in the base office's Industry division.
  const listStacks = typeof deps.listStacks === "function" ? deps.listStacks : () => [];
  // (corporationID) -> Set of itemIDs other work holds (open deliveries).
  const claimedItemIDs = typeof deps.claimedItemIDs === "function" ? deps.claimedItemIDs : () => new Set();
  // ({ itemID, quantity, key }) -> { success, ... }
  const consume = typeof deps.consume === "function" ? deps.consume : () => ({ success: false, errorMsg: "PI_CONSUME_UNAVAILABLE" });
  const industryDivision = typeof deps.industryDivision === "function" ? deps.industryDivision : () => 1;
  const baseOffice = typeof deps.baseOffice === "function" ? deps.baseOffice : () => 0;
  const setActiveHull = typeof deps.setActiveHull === "function" ? deps.setActiveHull : null;
  const stationName = typeof deps.stationName === "function" ? deps.stationName : (id) => `station ${id}`;
  const typeName = typeof deps.typeName === "function" ? deps.typeName : (id) => `type ${id}`;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const queue = deps.queue || null;
  // The member ledger; one of its own over the same table when none is given.
  const ledger = deps.ledger || createMemberLedger({ repo, table, now, log });
  // Phase 6: { spawn, status, warpOut, despawn, bookLoss } (lib/pi/piFlight), or null (off grid only).
  const flight = deps.flight && typeof deps.flight.spawn === "function" ? deps.flight : null;
  // Hulls in space are transient: one saved by another run of the server is gone.
  const bootID = String(deps.bootID || `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  const notes = new Map(); // corpID -> [text]
  const resting = new Map(); // corpID -> Map(colony key -> { name, why }), since the last tick began
  const running = new Set();
  const flyingCorps = new Set(); // corps with a trip on grid, for tickFlights
  let counter = 0;

  function warn(message) {
    if (log) log.warn(`[piPickups] ${message}`);
  }

  const pathOf = (corpID, tripID) => `/piPickups/${corpID}/${tripID}`;
  const refOf = (characterID, planetID) => `pi:${characterID}:${planetID}`;

  function read(path) {
    const result = repo.read(table, path);
    return result && result.success ? result.data : null;
  }

  function trips(corpID) {
    return Object.values(read(`/piPickups/${corpID}`) || {}).filter((entry) => entry && entry.tripID);
  }

  function save(corpID, trip) {
    const written = repo.write(table, pathOf(corpID, trip.tripID), trip);
    if (written && written.success === false) warn(`trip ${trip.tripID} not saved: ${written.errorMsg || "write failed"}`);
    return trip;
  }

  function activeOf(corpID, characterID) {
    return trips(corpID).find((trip) => trip.characterID === characterID && ACTIVE_STAGES.includes(trip.stage)) || null;
  }

  function tripMs(corpID, fromSystemID, toSystemID) {
    const count = jumps(fromSystemID, toSystemID, corpID); // the corp's own way (C97)
    return TRIP_BASE_MS + TRIP_PER_JUMP_MS * (Number.isFinite(count) && count > 0 ? count : 0);
  }

  // ---- the pilot's ship ----

  function board(trip) {
    if (!trip.hullID || !setActiveHull) return;
    let result = null;
    try {
      result = setActiveHull(trip.characterID, trip.hullID);
    } catch (error) {
      result = { success: false, errorMsg: error.message };
    }
    if (result && result.success === false) warn(`member ${trip.characterID} could not board ${trip.hullID}: ${result.errorMsg}`);
  }

  function leaveHull(trip) {
    if (!trip.hullID || !setActiveHull) return;
    const leave = (previousID) => {
      try {
        return setActiveHull(trip.characterID, previousID, trip.hullID);
      } catch (error) {
        return { success: false, errorMsg: error.message };
      }
    };
    let result = leave(trip.previousHullID || null);
    if (result && result.success === false && trip.previousHullID && result.errorMsg === "PLAYER_CORP_MEMBER_NO_SHIP") result = leave(null);
    if (result && result.success === false) warn(`member ${trip.characterID} could not leave ${trip.hullID}: ${result.errorMsg}`);
  }

  // The record leaves; a line stays in the log (last MAX_LOG).
  function close(corpID, trip, stage, note = null) {
    const lines = ((read(`/piPickupLog/${corpID}`) || {}).lines || []).filter((line) => line.tripID !== trip.tripID);
    const atMs = now();
    // The colony keeps its last pickup: the Planets card's line once this one leaves the log.
    if (stage === "done" && !trip.setup && typeof colonies.notePickup === "function") {
      const tax = trip.tax ? ((trip.tax.import && trip.tax.import.amount) || 0) + ((trip.tax.export && trip.tax.export.amount) || 0) : 0;
      const carried = (trip.goods || []).reduce((sum, good) => sum + (Number(good.quantity) || 0), 0);
      colonies.notePickup(corpID, trip.characterID, trip.planetID, { at: atMs, carried, tax, real: trip.real === true });
      // One INFO line per finished pickup (owner/MA 15 Dec): PI is provable from the log, no DB read.
      if (log && typeof log.info === "function") {
        let next = "?";
        try {
          const record = colonies.get(corpID, trip.characterID, trip.planetID);
          const at = record && typeof colonies.nextPickupAt === "function" ? colonies.nextPickupAt(record) : 0;
          if (at > 0) next = new Date(at).toISOString();
        } catch (_) { /* the line is a courtesy */ }
        log.info(`[piPickups] corp=${corpID} pilot=${trip.characterID} planet=${trip.planetName || trip.planetID} carried=${carried} tax=${tax} ISK next=${next}${trip.real === true ? " (flown)" : ""}`);
      }
    }
    lines.unshift({
      tripID: trip.tripID,
      characterID: trip.characterID,
      planetID: trip.planetID,
      solarSystemID: trip.solarSystemID,
      product: trip.product,
      stage,
      setup: trip.setup === true,
      // Flown on grid (phase 6); the Work card says "(flown)".
      real: trip.real === true,
      goods: trip.goods || [],
      ...(trip.lostGoods && trip.lostGoods.length ? { lostGoods: trip.lostGoods } : {}),
      inputs: trip.claimed || [],
      tax: trip.tax ? { import: trip.tax.import ? trip.tax.import.amount : 0, export: trip.tax.export ? trip.tax.export.amount : 0, credited: Boolean(trip.tax.credited) } : null,
      note: note || trip.note || null,
      atMs,
    });
    repo.write(table, `/piPickupLog/${corpID}`, { lines: lines.slice(0, MAX_LOG) });
    repo.remove(table, pathOf(corpID, trip.tripID));
    ledger.release(corpID, trip.characterID, refOf(trip.characterID, trip.planetID));
  }

  // ---- factory inputs ----

  // What the colony would use for the hours it worked since its last pickup
  // (until its storage filled), from its saved inputsPerHour.
  function inputsNeeded(record, at) {
    const hours = colonies.stock(record, at).hours;
    const out = [];
    for (const [typeID, perHour] of Object.entries(record.inputsPerHour || {})) {
      const quantity = Math.ceil((Number(perHour) || 0) * hours - 1e-9);
      if (toPositiveInt(typeID, 0) && quantity > 0) out.push({ typeID: toPositiveInt(typeID, 0), quantity });
    }
    return out.sort((a, b) => a.typeID - b.typeID);
  }

  // The office stacks the corp's trips have planned to draw and not yet
  // consumed (a drop's Stack All leaves them be).
  function drawnItemIDs(corporationID) {
    const ids = new Set();
    for (const trip of trips(toPositiveInt(corporationID, 0))) {
      if (!ACTIVE_STAGES.includes(trip.stage) || trip.inputsTaken) continue;
      for (const draw of trip.draws || []) if (toPositiveInt(draw && draw.itemID, 0)) ids.add(toPositiveInt(draw.itemID, 0));
    }
    return ids;
  }

  // The stacks to draw for `needed`, never the ones other work holds:
  // { draws: [{ itemID, typeID, quantity }], claimed: [{ typeID, quantity }] }.
  function planClaim(corpID, stationID, needed) {
    const held = new Set(claimedItemIDs(corpID) || []);
    // Stacks another trip of this corp has planned but not yet consumed (an input
    // consume that could not be confirmed) are held too, so two trips never plan one stack.
    for (const other of trips(corpID)) {
      if (!ACTIVE_STAGES.includes(other.stage) || other.inputsTaken) continue;
      for (const draw of other.draws || []) held.add(draw.itemID);
    }
    const draws = [];
    const claimed = [];
    for (const line of needed) {
      let left = line.quantity;
      let got = 0;
      const stacks = (listStacks(corpID, stationID, line.typeID) || [])
        .filter((stack) => toPositiveInt(stack.typeID, 0) === line.typeID && !held.has(stack.itemID))
        .sort((a, b) => Number(a.itemID) - Number(b.itemID));
      for (const stack of stacks) {
        if (left <= 0) break;
        const take = Math.min(left, toPositiveInt(stack.quantity, 0));
        if (take <= 0) continue;
        draws.push({ itemID: stack.itemID, typeID: line.typeID, quantity: take });
        left -= take;
        got += take;
      }
      if (got > 0) claimed.push({ typeID: line.typeID, quantity: got });
    }
    return { draws, claimed };
  }

  function fractionOf(needed, claimed) {
    let fraction = 1;
    for (const line of needed) {
      const have = (claimed.find((entry) => entry.typeID === line.typeID) || {}).quantity || 0;
      fraction = Math.min(fraction, have / line.quantity);
    }
    return Math.max(0, Math.min(1, fraction));
  }

  // Consumes the saved draws, each under its own key; a stack gone since the
  // plan gives that much less (the goods scale with what was really taken).
  function takeInputs(corpID, trip) {
    if (trip.inputsTaken || !(trip.draws || []).length) return { ...trip, inputsTaken: true };
    // Taking an input is on disk at once (itemStore's receipt fence); the trip
    // row that names it must be there first, or a kill loses the inputs with
    // no trip to return them (#485 review 25). Not on disk: next pass.
    const fenced = typeof repo.flushTableSync === "function" ? repo.flushTableSync(table) : { success: true };
    if (!fenced || fenced.success !== true) return trip;
    const failed = new Map();
    for (const draw of trip.draws) {
      let result = null;
      try {
        result = consume({ itemID: draw.itemID, quantity: draw.quantity, key: `pi-in:${corpID}:${trip.tripID}:${draw.itemID}` });
      } catch (error) {
        result = { success: false, ambiguous: true, errorMsg: error.message };
      }
      if (result && result.ambiguous) return trip; // the same keys are tried again next pass
      if (!result || result.success !== true) failed.set(draw.itemID, draw);
    }
    let next = { ...trip, inputsTaken: true };
    if (failed.size) {
      warn(`trip ${trip.tripID}: ${failed.size} input stack(s) were gone`);
      const claimed = (trip.claimed || []).map((line) => ({
        typeID: line.typeID,
        quantity: line.quantity - [...failed.values()].filter((draw) => draw.typeID === line.typeID).reduce((sum, draw) => sum + draw.quantity, 0),
      })).filter((line) => line.quantity > 0);
      // The goods follow what was really taken, from the fraction the trip started with.
      const taken = fractionOf(trip.needed || [], claimed);
      next = { ...next, claimed, inputFraction: (Number.isFinite(trip.inputFraction) ? trip.inputFraction : 1) * taken };
      if (Number.isFinite(trip.inputUnits)) next.inputUnits = Math.floor(trip.inputUnits * taken + 1e-9);
    }
    save(corpID, next);
    return next;
  }

  // ---- starting trips ----

  function dueAt(record, at) {
    if (record.pickupRetryAt && at < record.pickupRetryAt) return false;
    if (!record.setupPaid) return !(record.setupRetryAt && at < record.setupRetryAt);
    const next = colonies.nextPickupAt(record);
    return next !== null && at >= next;
  }

  function note(corpID, text) {
    if (!notes.has(corpID)) notes.set(corpID, []);
    const list = notes.get(corpID);
    if (!list.includes(text) && list.length < MAX_LIST) list.push(text);
  }

  async function start(corpID, member, record, hull) {
    const meta = eveJs.planetMeta(record.planetID);
    const name = (meta && meta.itemName) || `planet ${record.planetID}`;
    if (!flight && playerPresent(record.solarSystemID)) {
      note(corpID, `${member.name || member.memberID}: a player is in the system of ${name}, the pickup waits`);
      return false;
    }
    let colony = record;
    let setup = false;
    if (!colony.setupPaid) {
      const paid = await colonies.paySetup(corpID, colony.characterID, colony.planetID);
      if (!paid.success) {
        note(corpID, `${member.name || member.memberID}: setup of ${name} not paid (${paid.errorMsg})`);
        return false;
      }
      colony = paid.data.record;
      setup = true;
    }
    const at = now();
    const hold = holdOf(member, hull) || null;
    const holdM3 = hold && Number(hold.m3) > 0 ? Number(hold.m3) : null;
    if (!setup && holdM3 !== null) {
      // A hold that takes not one unit of anything stored: no trip (it would carry nothing, every day).
      const stock = colonies.stock(colony, at);
      const lines = mergeGoods(stock.carry, [{ typeID: colony.product, quantity: stock.made }]);
      if (lines.length && !lines.some((line) => (Number(volumeOf(line.typeID)) || 0) <= holdM3 + 1e-9)) {
        note(corpID, `${member.name || member.memberID}: the PI ship's hold is too small for the goods at ${name}`);
        return false;
      }
    }
    let needed = [];
    let plan = { draws: [], claimed: [] };
    let inputFraction = 1;
    let inputUnits = null;
    if (!setup && colony.kind === "factory") {
      needed = inputsNeeded(colony, at);
      plan = planClaim(corpID, member.homeStationID, needed);
      const stock = colonies.stock(colony, at);
      const made = Math.max(0, Math.trunc(Number(stock.made) || 0));
      const fraction = needed.length ? fractionOf(needed, plan.claimed) : 1;
      const units = Math.floor(made * fraction + 1e-9);
      if (needed.length && units < 1) {
        // The inputs make no whole unit (one is missing, or too little of it): none is used. A colony with
        // stored goods still ships them alone, with no input and no import tax.
        needed = [];
        plan = { draws: [], claimed: [] };
        if (!(stock.carry || []).length) {
          note(corpID, `${member.name || member.memberID}: no inputs for ${typeName(colony.product)} at ${stationName(member.homeStationID)}`);
          return false;
        }
        inputFraction = 0;
        inputUnits = 0;
      } else if (fraction < 1) {
        // Inputs are claimed in the recipe's ratio: each need scales with the units they make, so none is used up for nothing.
        // Nothing is held by the first plan (a trip's draws are saved with the trip), so no excess is ever claimed.
        const scaled = needed
          .map((line) => ({ typeID: line.typeID, quantity: Math.ceil(line.quantity * units / made - 1e-9) }))
          .filter((line) => line.quantity > 0);
        const second = planClaim(corpID, member.homeStationID, scaled);
        needed = scaled;
        plan = second;
        inputFraction = Math.min(units / made, (units / made) * fractionOf(scaled, second.claimed));
        inputUnits = units;
      }
    }
    const baseSystemID = toPositiveInt(systemOf(member.homeStationID), 0);
    const out = tripMs(corpID, baseSystemID, colony.solarSystemID);
    let tripID = `${at}-${counter += 1}`;
    while ((read(pathOf(corpID, tripID)) || {}).tripID) tripID = `${at}-${counter += 1}`;
    const trip = {
      tripID,
      corporationID: corpID,
      characterID: colony.characterID,
      planetID: colony.planetID,
      planetName: name,
      solarSystemID: colony.solarSystemID,
      product: colony.product,
      kind: colony.kind,
      setup,
      hullID: hull.hullID,
      // The ship's item, for a loss on grid (phase 6).
      hullItemID: toPositiveInt(hull.itemID, 0) || null,
      hullTypeID: hull.typeID,
      previousHullID: member.activeHullID || null,
      stationID: toPositiveInt(member.homeStationID, 0),
      baseSystemID,
      holdM3,
      holdIsSpecial: Boolean(hold && hold.special),
      needed,
      draws: plan.draws,
      claimed: plan.claimed,
      inputFraction,
      ...(inputUnits === null ? {} : { inputUnits }),
      inputsTaken: false,
      stage: "outbound",
      createdAtMs: at,
      backMs: out,
      arriveAtMs: at + out,
    };
    save(corpID, trip);
    board(trip);
    takeInputs(corpID, trip);
    return true;
  }

  // A paid colony's CC level or product change that builds something is paid
  // here, after the pickups start (lib/pi/colonies payChange). A colony with a
  // trip under way waits for it to end, and one that is due is picked up
  // first (paying moves its accrual start, so it would wait another two days),
  // unless its pickup has been due for a day without starting. One of a colony
  // that rests is not paid until it no longer does.
  async function payChanges(corpID, records, members, at) {
    if (typeof colonies.payChange !== "function") return;
    const underWay = flyingKeys(corpID);
    for (const record of records) {
      if (!record.pendingChange || !record.setupPaid || underWay.has(keyOf(record.characterID, record.planetID))) continue;
      const owner = members.get(record.characterID);
      if (owner && rests(corpID, owner, record)) continue;
      if (dueAt(record, at) && !dueAt(record, at - DAY_MS)) continue;
      try {
        const paid = await colonies.payChange(corpID, record.characterID, record.planetID);
        if (!paid.success && paid.errorMsg !== "PI_CHANGE_IN_FLIGHT") {
          const meta = eveJs.planetMeta(record.planetID);
          const member = members.get(record.characterID) || {};
          note(corpID, `${member.name || record.characterID}: change of ${(meta && meta.itemName) || `planet ${record.planetID}`} not paid (${paid.errorMsg})`);
        }
      } catch (error) {
        warn(`corp=${corpID} change of planet ${record.planetID} not paid: ${error.message}`);
      }
    }
  }

  const keyOf = (characterID, planetID) => `${toPositiveInt(characterID, 0)}:${toPositiveInt(planetID, 0)}`;

  // The colonies (characterID:planetID) with a trip under way, read once.
  function flyingKeys(corpID) {
    return new Set(trips(corpID).filter((trip) => ACTIVE_STAGES.includes(trip.stage)).map((trip) => keyOf(trip.characterID, trip.planetID)));
  }

  // The trip under way of this colony, or null.
  function activeTripOf(corpID, characterID, planetID) {
    const key = keyOf(characterID, planetID);
    return trips(corpID).find((trip) => ACTIVE_STAGES.includes(trip.stage) && keyOf(trip.characterID, trip.planetID) === key) || null;
  }

  // Whether a trip of this colony is under way.
  function flying(corpID, record) {
    return Boolean(activeTripOf(corpID, record.characterID, record.planetID));
  }

  // The PI ship the pilot would take the colony's pickup in, or why not:
  // { hull } | { blocked }.
  function fitOf(corpID, member) {
    const hull = piShipOf(corpID, member);
    if (!hull) return { blocked: `${member.name || member.memberID} has no PI ship at its base` };
    return { hull };
  }

  function planetName(record) {
    let meta = null;
    try {
      meta = eveJs.planetMeta(record.planetID);
    } catch (_) {
      // no name: the planet's id stands in
    }
    return (meta && meta.itemName) || `planet ${record.planetID}`;
  }

  const labelOf = (record) => `PI pickup at ${planetName(record)}`;

  // Why the colony rests, or null.
  function restsWhy(corpID, member, record) {
    if (member.isPiPilot !== true && !(Array.isArray(member.roles) && member.roles.includes("pi"))) return "no PI pilot now";
    try {
      const baseSystemID = toPositiveInt(systemOf(member.homeStationID), 0);
      if (belowFloor(corpID, record.solarSystemID)) return "under the PI ship's security floor";
      if (baseSystemID && !Number.isFinite(Number(jumps(baseSystemID, record.solarSystemID)))) return "cannot be reached";
    } catch (_) {
      // not known: the pilot goes
    }
    return null;
  }

  function rests(corpID, member, record) {
    const why = restsWhy(corpID, member, record);
    if (!why) return false;
    if (!resting.has(corpID)) resting.set(corpID, new Map());
    resting.get(corpID).set(keyOf(record.characterID, record.planetID), { name: planetName(record), why });
    return true;
  }

  // The resting colonies as one line (none: an empty list).
  function restingLine(corpID) {
    const byWhy = new Map();
    for (const { name, why } of (resting.get(corpID) || new Map()).values()) byWhy.set(why, [...(byWhy.get(why) || []), name]);
    const parts = [...byWhy].map(([why, names]) => `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} (${why})`);
    return parts.length ? [`PI colonies waiting: ${parts.join("; ")}`] : [];
  }

  // Starts the trip (the pilot is already held). A start that threw after
  // saving its trip keeps the pilot: the trip flies. true when it started.
  async function begin(corpID, member, record, hull) {
    let started = false;
    try {
      started = await start(corpID, member, record, hull);
    } catch (error) {
      warn(`corp=${corpID} pickup of planet ${record.planetID} not started: ${error.message}`);
    }
    return started || flying(corpID, record);
  }

  // Hands the due pickups to their pilots (without a queue).
  async function assign(corpID, records, members, at) {
    const due = records.filter((record) => dueAt(record, at))
      .sort((a, b) => (Number(a.lastPickupAt) || 0) - (Number(b.lastPickupAt) || 0) || a.characterID - b.characterID || a.planetID - b.planetID);
    for (const record of due) {
      if (!ledger.isFree(corpID, record.characterID)) continue;
      const member = members.get(record.characterID);
      if (!member || member.docked === false || !(Number(member.homeStationID) > 0)) continue;
      if (rests(corpID, member, record)) continue;
      const fit = fitOf(corpID, member);
      if (!fit.hull) {
        note(corpID, fit.blocked);
        continue;
      }
      // Held before anything is paid or saved; let go when the trip does not start.
      const ref = refOf(record.characterID, record.planetID);
      const label = labelOf(record);
      const held = ledger.claim(corpID, record.characterID, { kind: "pi", ref, label });
      if (!held.success) {
        warn(`corp=${corpID} member=${record.characterID} not held for planet ${record.planetID}: ${held.errorMsg}`);
        continue;
      }
      if (!(await begin(corpID, member, record, fit.hull))) ledger.release(corpID, record.characterID, ref);
    }
  }

  // ---- the work queue (work queue step 3) ----

  const colonyOf = (corpID, order) => {
    const payload = order.payload || {};
    return colonies.get(corpID, toPositiveInt(payload.characterID, 0), toPositiveInt(payload.planetID, 0));
  };

  // When the pickup became due (work queue 3.4): two days after the last
  // pickup or the setup (sooner once storage is full: colonies.nextPickupAt),
  // and not before its retry time. A setup not yet paid is stamped by the queue (undefined).
  function readySinceOf(record) {
    // dueAt waits for pickupRetryAt before the setup too.
    const from = record.setupPaid ? Number(colonies.nextPickupAt(record)) || 0 : Number(record.setupRetryAt) || 0;
    const since = Math.max(from, Number(record.pickupRetryAt) || 0);
    return since > 0 ? since : undefined;
  }

  // The due colonies as the orders the queue should hold. A colony whose trip
  // has started is not listed: its order is assigned, and once the trip closes
  // the order goes with it. Nor is one its pilot could not fly apart from being
  // busy (no PI ship at its base, no home station) or one that rests: that is
  // no work to wait for, so it is noted for the Plans page instead. A setup the
  // pilot could not pay for is already out (dueAt waits for setupRetryAt).
  function publish(corpID, records, at, members = new Map()) {
    if (!queue) return;
    const underWay = flyingKeys(corpID);
    // A pilot busy right now (held in the ledger, or its PI ship out on a trip)
    // is not one who cannot fly: its colonies stay on the queue and wait their turn.
    const pilotsOnTrips = new Set([...underWay].map((key) => Number(key.split(":")[0])));
    const verdicts = new Map(); // characterID -> flyable, worked out once per pilot
    const flyable = (record) => {
      const member = members.get(record.characterID);
      if (!member) return false;
      if (rests(corpID, member, record)) return false;
      if (!verdicts.has(member.memberID)) {
        let verdict = true;
        if (!ledger.isFree(corpID, member.memberID) || pilotsOnTrips.has(member.memberID)) verdict = true;
        else if (!(Number(member.homeStationID) > 0)) {
          note(corpID, `${member.name || member.memberID} has no home station`);
          verdict = false;
        } else {
          const fit = fitOf(corpID, member);
          if (!fit.hull) note(corpID, fit.blocked);
          verdict = Boolean(fit.hull);
        }
        verdicts.set(member.memberID, verdict);
      }
      return verdicts.get(member.memberID);
    };
    const orders = records.filter((record) => dueAt(record, at) && !underWay.has(keyOf(record.characterID, record.planetID)) && flyable(record)).map((record) => ({
      orderID: refOf(record.characterID, record.planetID),
      type: "pi",
      label: labelOf(record),
      priority: "high",
      reason: record.setupPaid ? "PI pickup due" : "setup not done",
      readySinceMs: readySinceOf(record),
      needs: { roles: ["pi"], onlyMemberID: record.characterID },
      payload: { characterID: record.characterID, planetID: record.planetID },
    }));
    queue.publish(corpID, "pi", orders);
  }

  if (queue) {
    queue.consumer({
      type: "pi",
      roles: ["pi"],
      kind: "pi",
      // The ref this module reports to the ledger.
      hold: (corpID, order) => {
        const payload = order.payload || {};
        return { kind: "pi", ref: refOf(payload.characterID, payload.planetID), label: order.label };
      },
      fit: (corpID, order, member) => {
        const record = colonyOf(corpID, order);
        if (!record || !dueAt(record, now()) || flying(corpID, record)) return null;
        if (!(Number(member.homeStationID) > 0) || restsWhy(corpID, member, record)) return null;
        const fit = fitOf(corpID, member);
        if (!fit.hull) return { blocked: fit.blocked, closeness: 0 };
        return { cost: 0, data: { hull: fit.hull } };
      },
      // Under the module's guard, as the legacy tick: never while the flights
      // pass (or a tick) runs for the corp.
      start: async (corpID, order, member, data) => {
        if (running.has(corpID)) return { success: false, errorMsg: "PI_PASS_RUNNING" };
        running.add(corpID);
        try {
          const record = colonyOf(corpID, order);
          if (!record || !dueAt(record, now()) || flying(corpID, record)) return { success: false, errorMsg: "PICKUP_NOT_DUE" };
          if (!(await begin(corpID, member, record, data.hull))) return { success: false, errorMsg: "PICKUP_NOT_STARTED" };
          const trip = activeTripOf(corpID, record.characterID, record.planetID);
          return { success: true, ref: trip ? pathOf(corpID, trip.tripID) : null };
        } finally {
          running.delete(corpID);
        }
      },
      // Done once no trip of the colony is under way (it closed, or never saved).
      // Asked of the trips, not the colony: a colony dropped mid-trip still has
      // its trip flying, and settling the order would let the pilot's hold go.
      finished: (corpID, order) => {
        const payload = order.payload || {};
        return !activeTripOf(corpID, payload.characterID, payload.planetID);
      },
    });
  }

  // ---- stages ----

  function abort(corpID, trip, reason) {
    const carried = {};
    for (const kind of ["import", "export"]) if ((trip.paid || {})[kind] && trip.tax && trip.tax[kind]) carried[kind] = trip.tax[kind];
    colonies.deferPickup(corpID, trip.characterID, trip.planetID, now() + RETRY_MS,
      Object.keys(carried).length && trip.taxEpoch !== undefined ? { epoch: trip.taxEpoch, tax: carried } : null);
    save(corpID, { ...trip, stage: "failing", note: reason });
  }

  // The tax's money keys belong to the colony's pickup epoch (its last
  // pickup), the kind and the amount, not to the trip: a trip that aborts and
  // the next one for the same pickup share them, so the pilot is never charged
  // twice for it and a credit the corp missed lands once (A3.5, A3-N3). A trip
  // saved before taxEpoch existed keeps its own trip keys.
  function taxKeyOf(corpID, trip, kind, amount, what) {
    if (trip.taxEpoch === undefined || trip.taxEpoch === null) return `${what}:${corpID}:${trip.tripID}:${kind}`;
    return `${what}:${corpID}:${trip.characterID}:${trip.planetID}:${trip.taxEpoch}:${trip.setup ? "setup" : "pickup"}:${kind}:${amount}`;
  }

  // Charges one tax and credits our corp when it owns the office. Returns
  // "done", "wait" (try again next pass) or "nofunds".
  async function payTax(corpID, trip, kind) {
    const line = trip.tax[kind];
    if (!line || !(line.amount > 0)) return "done";
    const paid = trip.paid || {};
    if (!paid[kind]) {
      const charged = await eveJs.chargeMember({
        characterID: trip.characterID,
        amount: line.amount,
        entryTypeID: kind === "import" ? eveJs.journal.PLANETARY_IMPORT_TAX : eveJs.journal.PLANETARY_EXPORT_TAX,
        description: kind === "import" ? "Planetary import tax" : "Planetary export tax",
        referenceID: trip.planetID,
        key: taxKeyOf(corpID, trip, kind, line.amount, "pi-tax"),
      });
      if (!charged.success) return noFunds(charged.errorMsg) ? "nofunds" : "wait";
      paid[kind] = true;
      trip.paid = { ...paid };
      save(corpID, trip);
    }
    if (line.credit && !(trip.paid || {})[`${kind}Credit`]) {
      const credited = await eveJs.creditCorp({
        corporationID: corpID,
        amount: line.amount,
        entryTypeID: kind === "import" ? eveJs.journal.PLANETARY_IMPORT_TAX : eveJs.journal.PLANETARY_EXPORT_TAX,
        description: `${kind === "import" ? "Planetary import tax" : "Planetary export tax"} on ${trip.planetName}`,
        key: taxKeyOf(corpID, trip, kind, line.amount, "pi-credit"),
        characterID: trip.characterID,
      });
      if (!credited.success) return "wait";
      trip.paid = { ...(trip.paid || {}), [`${kind}Credit`]: true };
      save(corpID, trip);
    }
    return "done";
  }

  // Fixes the goods and the tax from the colony now, once.
  function fixGoods(corpID, trip) {
    const at = now();
    const record = colonies.get(corpID, trip.characterID, trip.planetID);
    let goods = [];
    let stocked = []; // the stock before a factory's input fraction
    if (record && !trip.setup) {
      const stock = colonies.stock(record, at);
      stocked = mergeGoods(stock.carry, [{ typeID: record.product, quantity: stock.made }]);
      const madeNow = Math.floor(stock.made * (Number.isFinite(trip.inputFraction) ? trip.inputFraction : 1) + 1e-9);
      // The inputs a trip took make no more than inputUnits, however long it flew.
      goods = mergeGoods(stock.carry, [{ typeID: record.product, quantity: Number.isFinite(trip.inputUnits) ? Math.min(madeNow, trip.inputUnits) : madeNow }]);
    }
    // As much as the ship's hold takes: what does not fit stays stored at
    // the colony (left, its carry once the pickup is recorded).
    let cap = trip.holdM3 === null || trip.holdM3 === undefined ? Infinity : trip.holdM3;
    const fitted = [];
    for (const line of goods) {
      const volume = Number(volumeOf(line.typeID)) || 0;
      const quantity = volume > 0 ? Math.min(line.quantity, Math.floor((cap + 1e-9) / volume)) : line.quantity;
      if (quantity <= 0) continue;
      fitted.push({ typeID: line.typeID, quantity });
      cap -= quantity * volume;
    }
    const meta = eveJs.planetMeta(trip.planetID);
    // The pilot's own rate, as eve.js charges a player at that office.
    const office = meta ? eveJs.customsOffice(trip.planetID, corpID, trip.characterID) : null;
    const taxFor = (list, calc) => {
      if (!office || !list.length) return { amount: 0 };
      const commodities = {};
      for (const line of list) commodities[line.typeID] = line.quantity;
      const amount = Math.round(calc(meta.typeID, commodities, office.taxRate));
      return { amount, rate: office.taxRate, officeID: office.officeID, credit: amount > 0 && office.ownerCorpID === corpID };
    };
    const tax = {
      import: taxFor(trip.claimed || [], (planetTypeID, commodities, rate) => eveJs.importTax(planetTypeID, commodities, rate)),
      export: taxFor(fitted, (planetTypeID, commodities, rate) => eveJs.exportTax(planetTypeID, commodities, rate)),
    };
    // A tax an aborted trip of this same pickup already charged keeps its line
    // (amount and keys), so the retry never charges it again (A3.5).
    const taxEpoch = record ? Number(record.lastPickupAt) || 0 : 0;
    const carry = record && record.taxCarry && Number(record.taxCarry.epoch) === taxEpoch ? record.taxCarry.tax || {} : {};
    for (const kind of ["import", "export"]) if (carry[kind] && !trip.setup) tax[kind] = carry[kind];
    tax.credited = tax.import.credit === true || tax.export.credit === true;
    const left = goods.map((line) => ({ typeID: line.typeID, quantity: line.quantity - ((fitted.find((entry) => entry.typeID === line.typeID) || {}).quantity || 0) }))
      .filter((line) => line.quantity > 0);
    // What leaves the colony's stock: all of it but `left` (a factory's unmade share was never stored).
    const removed = stocked.map((line) => ({ typeID: line.typeID, quantity: line.quantity - ((left.find((entry) => entry.typeID === line.typeID) || {}).quantity || 0) }))
      .filter((line) => line.quantity > 0);
    return { ...trip, goods: fitted, left, removed, tax, taxEpoch, fixed: true, fixedAtMs: at, paid: trip.paid || {}, ...(office ? {} : { note: "no customs office, no tax" }) };
  }

  // Fixes the goods once and settles the tax, the same for a trip off grid
  // and one on grid. -> { outcome: "done" | "wait" | "aborted", trip }.
  async function settle(corpID, trip) {
    if (!trip.fixed) {
      // Off grid without a flight: the pilot at the planet waits while a player is there (phase 4).
      if (!trip.real && !flight && playerPresent(trip.solarSystemID)) return { outcome: "wait", trip };
      trip = fixGoods(corpID, trip);
      save(corpID, trip);
    }
    const attempts = (trip.attempts || 0) + 1;
    const settled = trip.paid || {};
    if (balanceOf && !settled.import && !settled.export) {
      const total = ((trip.tax.import && trip.tax.import.amount) || 0) + ((trip.tax.export && trip.tax.export.amount) || 0);
      const balance = balanceOf(trip.characterID);
      if (total > 0 && balance !== null && balance !== undefined && Number.isFinite(Number(balance)) && Number(balance) < total) {
        abort(corpID, trip, "could not pay the customs tax");
        return { outcome: "aborted", trip };
      }
    }
    for (const kind of ["import", "export"]) {
      const outcome = await payTax(corpID, trip, kind);
      if (outcome === "nofunds") {
        abort(corpID, trip, `could not pay the ${kind} tax`);
        return { outcome: "aborted", trip };
      }
      if (outcome === "wait") {
        if (attempts >= MAX_ATTEMPTS) {
          abort(corpID, trip, `the ${kind} tax was not settled`);
          return { outcome: "aborted", trip };
        }
        trip = { ...trip, attempts };
        save(corpID, trip);
        return { outcome: "wait", trip };
      }
    }
    if (!trip.setup) recordPickup(corpID, trip);
    return { outcome: "done", trip };
  }

  // The colony gives up the trip's goods (once per trip); what the hold left stays there.
  function recordPickup(corpID, trip) {
    colonies.recordPickup(corpID, trip.characterID, trip.planetID, trip.fixedAtMs, {
      tripID: trip.tripID,
      left: Array.isArray(trip.left) ? trip.left : null,
      taken: Array.isArray(trip.removed) ? trip.removed : trip.goods || [],
    });
  }

  async function atPlanet(corpID, trip) {
    if (now() < Number(trip.arriveAtMs || 0)) return;
    const settled = await settle(corpID, trip);
    if (settled.outcome === "done") save(corpID, { ...settled.trip, stage: "inbound", arriveAtMs: now() + Number(trip.backMs || 0) });
  }

  // ---- on grid (phase 6) ----

  function flightCall(name, request) {
    try {
      return flight[name](request);
    } catch (error) {
      warn(`trip on grid: ${name} failed: ${error.message}`);
      return null;
    }
  }

  // Removes the ship if it may still be in space (spawned this boot). True
  // once it is gone (removed, already gone, or a ship of an earlier boot).
  function removeShip(trip) {
    const grid = trip.grid || {};
    if (!flight || !grid.entityID || grid.bootID !== bootID) return true;
    const removed = flightCall("despawn", { solarSystemID: trip.solarSystemID, entityID: grid.entityID });
    if (removed && removed.success === true) return true;
    const status = flightCall("status", { solarSystemID: trip.solarSystemID, entityID: grid.entityID });
    if (status === "gone" || status === "lost") return true;
    warn(`trip ${trip.tripID}: the PI ship ${grid.entityID} was not removed: ${(removed && removed.errorMsg) || "refused"}`);
    return false;
  }

  // The ship is out of space without a loss (removed, a restart, never
  // spawned): the trip goes on off grid. Not settled yet: it settles at the
  // planet as off grid when its load time is up; settled: it flies home.
  function leaveGrid(corpID, trip, why = null) {
    const grid = trip.grid || {};
    const next = grid.state === "warping"
      ? { ...trip, stage: "inbound", arriveAtMs: now() + Number(trip.backMs || 0) }
      : { ...trip, stage: "atPlanet", arriveAtMs: Math.max(now(), Number(grid.leaveAtMs || 0)) };
    next.grid = { ...grid, state: "left" };
    if (why) next.note = why;
    save(corpID, next);
  }

  // The ship was killed. What it carried is lost (about half is in the
  // wreck): the goods once loaded (the colony was picked up, the tax already
  // paid stays paid), else nothing (the inputs were unloaded on arrival). The
  // loss and the wreck claim are booked once (lib/salvage/hullLoss); the
  // record leaves as "lost".
  function lose(corpID, trip) {
    let grid = { ...trip.grid };
    if (grid.state !== "lost") {
      grid = { ...grid, state: "lost", lostAtMs: now() };
      trip = { ...trip, grid };
      save(corpID, trip);
    }
    // Goods fixed (a tax still unsettled when it died): they left the colony all the same.
    if (trip.fixed && !trip.setup) recordPickup(corpID, trip);
    // Tried once: a refusal is logged, not retried. The ship was seen killed, so
    // the loss is booked even when its wreck is gone (a restart in between).
    if (!grid.bookTried) {
      const booked = flightCall("bookLoss", {
        solarSystemID: trip.solarSystemID,
        entityID: grid.entityID,
        characterID: trip.characterID,
        corporationID: corpID,
        hullItemID: trip.hullItemID || null,
        key: `pi-loss:${corpID}:${trip.tripID}`,
      });
      if (!booked || booked.booked !== true) {
        warn(`trip ${trip.tripID}: loss of the PI ship not booked: ${(booked && booked.reason) || "refused"}`);
        leaveHull(trip); // a booked loss takes the hull itself (the pod goes home)
      }
      trip = { ...trip, grid: { ...grid, bookTried: true } };
      save(corpID, trip);
    }
    if (log && typeof log.info === "function") log.info(`[piPickups] ${trip.characterID}'s PI ship was lost at ${trip.planetName}`);
    close(corpID, { ...trip, goods: [], lostGoods: trip.fixed ? trip.goods || [] : [] }, "lost", "the PI ship was lost on grid");
  }

  async function onGrid(corpID, trip) {
    const grid = trip.grid || { state: "spawning", tries: 0 };
    if (grid.state === "lost") {
      lose(corpID, trip);
      return;
    }
    if (grid.state === "spawning") {
      const office = flight ? eveJs.customsOffice(trip.planetID, corpID, trip.characterID) : null;
      const result = flight ? flightCall("spawn", {
        corporationID: corpID,
        characterID: trip.characterID,
        hullTypeID: trip.hullTypeID,
        solarSystemID: trip.solarSystemID,
        planetID: trip.planetID,
        officeID: (office && office.officeID) || 0,
      }) : { success: false, errorMsg: "PI_FLIGHT_OFF" };
      const entityID = toPositiveInt(result && result.success === true && result.entityID, 0);
      if (!entityID) {
        const tries = (grid.tries || 0) + 1;
        const why = (result && result.errorMsg) || "SPAWN_FAILED";
        warn(`trip ${trip.tripID}: the PI ship did not spawn at ${trip.planetName}: ${why}`);
        if (tries >= MAX_SPAWN_TRIES || !flight) {
          leaveGrid(corpID, { ...trip, real: false, grid: { ...grid, tries, leaveAtMs: now() + AT_PLANET_MS } }, `not flown on grid (${why})`);
        } else {
          save(corpID, { ...trip, grid: { ...grid, tries } });
        }
        return;
      }
      const at = now();
      save(corpID, { ...trip, grid: { state: "waiting", entityID, bootID, spawnedAtMs: at, leaveAtMs: at + AT_PLANET_MS } });
      return;
    }
    if (grid.bootID !== bootID) {
      // The server restarted while the ship was in space (it is transient): nobody shot it.
      leaveGrid(corpID, trip);
      return;
    }
    const status = flightCall("status", { solarSystemID: trip.solarSystemID, entityID: grid.entityID });
    if (status === "lost") {
      lose(corpID, trip);
      return;
    }
    if (status !== "alive" && status !== "gone") {
      // Not readable (the look threw): tried again next pass, a few times.
      const unknown = (grid.unknown || 0) + 1;
      if (unknown < MAX_UNKNOWN) {
        save(corpID, { ...trip, grid: { ...grid, unknown } });
        return;
      }
      removeShip(trip);
      leaveGrid(corpID, trip, "the PI ship could not be followed on grid");
      return;
    }
    if (status === "gone") {
      removeShip(trip); // its controller too, if eve.js kept one
      leaveGrid(corpID, trip);
      return;
    }
    if (grid.state === "waiting") {
      if (now() < Number(grid.leaveAtMs || 0) || now() < Number(grid.retryAtMs || 0)) return;
      // The load time is up: settled exactly as off grid.
      const settled = await settle(corpID, trip);
      if (settled.outcome === "wait") {
        // The ship waits on grid; the tax is tried again a minute later, as off grid.
        save(corpID, { ...settled.trip, grid: { ...grid, retryAtMs: now() + GRID_RETRY_MS } });
        return;
      }
      if (settled.outcome === "aborted") {
        // Given up (the record is "failing" now): the ship leaves space empty
        // (giveUp tries again if it is still there).
        if (removeShip(trip)) {
          const failing = read(pathOf(corpID, trip.tripID));
          if (failing && failing.stage === "failing") save(corpID, { ...failing, grid: { ...(failing.grid || {}), state: "removed" } });
        }
        return;
      }
      trip = settled.trip;
      // About half the goods into the ship's cargo: what its wreck would hold.
      const cargo = halfOf(trip.goods);
      if (cargo.length) {
        const loaded = flightCall("load", { solarSystemID: trip.solarSystemID, entityID: grid.entityID, cargo });
        if (!loaded || loaded.success !== true) warn(`trip ${trip.tripID}: wreck cargo not loaded: ${(loaded && loaded.errorMsg) || "refused"}`);
      }
      const warped = flightCall("warpOut", { solarSystemID: trip.solarSystemID, entityID: grid.entityID });
      if (warped && warped.success === false) warn(`trip ${trip.tripID}: warp out refused: ${warped.errorMsg}`);
      save(corpID, { ...trip, grid: { ...grid, state: "warping", despawnAtMs: now() + WARP_OUT_MS } });
      return;
    }
    if (grid.state === "warping") {
      if (now() < Number(grid.despawnAtMs || 0)) return;
      // Not removed: tried again next pass, for a while.
      if (!removeShip(trip) && now() < Number(grid.despawnAtMs || 0) + REMOVE_GRACE_MS) return;
      leaveGrid(corpID, trip);
    }
  }

  // Goods (or returned inputs) into the base office's Industry division, one grant per type.
  function grant(corpID, trip, lines, keyPrefix, movedField) {
    const moved = { ...(trip[movedField] || {}) };
    const officeID = baseOffice(corpID, trip.stationID);
    for (const line of lines) {
      if (moved[line.typeID]) continue;
      let result = null;
      try {
        result = eveJs.depositGoods({
          corporationID: corpID,
          division: industryDivision(corpID),
          items: [{ typeID: line.typeID, quantity: line.quantity }],
          receiptKey: `${keyPrefix}:${corpID}:${trip.tripID}:${line.typeID}`,
          ...(officeID ? { officeID } : { nearSystemID: trip.baseSystemID }),
        });
      } catch (error) {
        result = { success: false, ambiguous: true, errorMsg: error.message };
      }
      if (!result || result.success !== true) {
        warn(`trip ${trip.tripID}: ${keyPrefix} of ${line.typeID} not granted: ${(result && result.errorMsg) || "refused"}`);
        return { trip: { ...trip, [movedField]: moved }, done: false };
      }
      moved[line.typeID] = true;
      trip = { ...trip, [movedField]: moved };
      save(corpID, trip);
    }
    return { trip, done: true };
  }

  function unload(corpID, trip) {
    const result = grant(corpID, trip, trip.goods || [], "pi", "moved");
    if (!result.done) return;
    const finished = result.trip;
    leaveHull(finished);
    const units = (finished.goods || []).reduce((sum, line) => sum + line.quantity, 0);
    if (units > 0) {
      statsHooks.recordPi(corpID, finished.characterID, {
        goods: finished.goods || [],
        tax: ((finished.tax && finished.tax.import && finished.tax.import.amount) || 0) + ((finished.tax && finished.tax.export && finished.tax.export.amount) || 0),
        place: finished.planetName,
      });
    }
    close(corpID, finished, "done", finished.setup ? "colony built" : null);
  }

  function giveUp(corpID, trip) {
    // A trip given up on grid: its ship leaves space if it is still there.
    if (trip.grid && ["waiting", "warping"].includes(trip.grid.state)) removeShip(trip);
    const result = grant(corpID, trip, trip.inputsTaken ? trip.claimed || [] : [], "pi-back", "returned");
    if (!result.done) return;
    leaveHull(result.trip);
    close(corpID, result.trip, "failed");
  }

  async function advance(corpID, delivery) {
    let trip = delivery;
    if (trip.stage === "outbound") {
      if (!trip.inputsTaken) {
        trip = takeInputs(corpID, trip);
        if (!trip.inputsTaken) return;
      }
      if (now() < Number(trip.arriveAtMs || 0)) return;
      if (playerPresent(trip.solarSystemID)) {
        if (!flight) return; // waits at the edge of the system
        // Phase 6: flown for real. The ship spawns at the customs office and spends the load time on grid.
        trip = { ...trip, stage: "onGrid", real: true, grid: { state: "spawning", tries: 0 } };
        save(corpID, trip);
        flyingCorps.add(corpID);
        await onGrid(corpID, trip);
        return;
      }
      trip = { ...trip, stage: "atPlanet", arriveAtMs: now() + AT_PLANET_MS };
      save(corpID, trip);
      return;
    }
    if (trip.stage === "atPlanet") {
      await atPlanet(corpID, trip);
      return;
    }
    if (trip.stage === "onGrid") {
      flyingCorps.add(corpID);
      await onGrid(corpID, trip);
      return;
    }
    if (trip.stage === "inbound") {
      if (now() < Number(trip.arriveAtMs || 0)) return;
      trip = { ...trip, stage: "unloading" };
      save(corpID, trip);
    }
    if (trip.stage === "unloading") unload(corpID, trip);
    else if (trip.stage === "failing") giveUp(corpID, trip);
  }

  // One pass for a corp. Never throws.
  async function tick(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || running.has(corpID)) return;
    running.add(corpID);
    try {
      for (const trip of trips(corpID)) {
        if (!ACTIVE_STAGES.includes(trip.stage)) continue;
        try {
          await advance(corpID, trip);
        } catch (error) {
          warn(`corp=${corpID} trip ${trip.tripID} stage failed: ${error.message}`);
        }
      }
      notes.set(corpID, []);
      resting.delete(corpID);
      const at = now();
      const records = colonies.list(corpID);
      // With a queue the due colonies are published here; the corp pass's
      // dispatcher starts them, then afterDispatch pays the changes.
      const members = new Map((readMembers(corpID) || []).map((member) => [member.memberID, member]));
      if (queue) {
        publish(corpID, records, at, members);
        return;
      }
      await assign(corpID, records, members, at);
      await payChanges(corpID, records, members, at);
    } catch (error) {
      warn(`corp=${corpID} pickup pass failed: ${error.message}`);
    } finally {
      running.delete(corpID);
    }
  }

  // On the work queue: the colony changes, after the dispatcher's pass, so a
  // due pickup still starts before its change is paid (paying moves the
  // accrual start). Never throws.
  async function afterDispatch(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!queue || !corpID || running.has(corpID)) return;
    running.add(corpID);
    try {
      const members = new Map((readMembers(corpID) || []).map((member) => [member.memberID, member]));
      await payChanges(corpID, colonies.list(corpID), members, now());
    } catch (error) {
      warn(`corp=${corpID} colony changes failed: ${error.message}`);
    } finally {
      running.delete(corpID);
    }
  }

  // A pass for PI alone (tests, a corp without the industry worker): the
  // dispatcher for "pi", then the colony changes. Never throws.
  async function dispatch(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!queue || !corpID) return;
    try {
      await queue.dispatch(corpID, { types: ["pi"] });
    } catch (error) {
      warn(`corp=${corpID} pickup dispatch failed: ${error.message}`);
    }
    await afterDispatch(corpID);
  }

  // Phase 6: the ships on grid only, every few seconds (the corp pass runs a
  // minute apart), so a hull leaves on time and a loss is seen at once. Never throws.
  async function tickFlights() {
    for (const corpID of [...flyingCorps]) {
      if (running.has(corpID)) continue;
      running.add(corpID);
      try {
        const flying = trips(corpID).filter((trip) => trip.stage === "onGrid");
        if (!flying.length) flyingCorps.delete(corpID);
        for (const trip of flying) {
          try {
            await onGrid(corpID, trip);
          } catch (error) {
            warn(`corp=${corpID} trip ${trip.tripID} on grid failed: ${error.message}`);
          }
        }
      } catch (error) {
        warn(`corp=${corpID} flight pass failed: ${error.message}`);
      } finally {
        running.delete(corpID);
      }
    }
  }

  // The boarded hull of an active trip.
  function isFlying(corporationID, memberID, hullID) {
    const trip = activeOf(toPositiveInt(corporationID, 0), toPositiveInt(memberID, 0));
    return Boolean(trip && trip.hullID && trip.hullID === hullID);
  }

  function isBusy(corporationID, memberID) {
    return Boolean(activeOf(toPositiveInt(corporationID, 0), toPositiveInt(memberID, 0)));
  }

  // Whether a pickup of this colony is under way (the Planets card).
  function isPlanetFlying(corporationID, characterID, planetID) {
    return flying(toPositiveInt(corporationID, 0), { characterID, planetID });
  }

  function describeMember(corporationID, memberID) {
    const trip = activeOf(toPositiveInt(corporationID, 0), toPositiveInt(memberID, 0));
    return trip ? `on a PI pickup at ${trip.planetName}` : null;
  }

  // Why pickups wait on the queue: what its dispatcher gave in the last pass.
  // Only this module's own text, as for the deliveries.
  function blockedOnQueue(corpID) {
    if (!queue) return [];
    return queue.describe(corpID).orders
      .filter((order) => order.type === "pi" && order.state === "open" && /has no PI ship at its base$/.test(order.blockedBy || ""))
      .map((order) => order.blockedBy);
  }

  // The last trips of the corp (newest first), for the Work card (phase 7) and the Plans page.
  function recent(corporationID, characterID = 0) {
    const lines = (read(`/piPickupLog/${toPositiveInt(corporationID, 0)}`) || {}).lines || [];
    const who = toPositiveInt(characterID, 0);
    return who ? lines.filter((line) => line.characterID === who) : lines;
  }

  function describe(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    return {
      active: trips(corpID).filter((trip) => ACTIVE_STAGES.includes(trip.stage)).slice(0, MAX_LIST)
        .map((trip) => ({ characterID: trip.characterID, planetID: trip.planetID, planet: trip.planetName, product: trip.product, stage: trip.stage, setup: trip.setup === true, real: trip.real === true })),
      recent: recent(corpID).slice(0, MAX_LIST),
      info: [...new Set([...restingLine(corpID), ...(notes.get(corpID) || []), ...blockedOnQueue(corpID)])].slice(0, MAX_LIST),
    };
  }

  // The pilots the trips hold, for the ledger's reconcile.
  function active(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    return trips(corpID).filter((trip) => ACTIVE_STAGES.includes(trip.stage)).map((trip) => ({
      memberID: toPositiveInt(trip.characterID, 0), kind: "pi", ref: refOf(trip.characterID, trip.planetID), label: `PI pickup at ${trip.planetName}`,
    }));
  }

  ledger.registerSource("piPickups", active, ["pi"]);

  return Object.freeze({ active, afterDispatch, describe, describeMember, dispatch, drawnItemIDs, isBusy, isFlying, isPlanetFlying, recent, tick, tickFlights });
}

module.exports = { ACTIVE_STAGES, AT_PLANET_MS, MAX_SPAWN_TRIES, PICKUP_EVERY_MS, RETRY_MS, WARP_OUT_MS, createPiPickups, halfOf };
