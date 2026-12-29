"use strict";

const statsHooks = require("../stats/statsHooks");
const { createMemberLedger } = require("../members/memberLedger");
const { countsAsHauler } = require("./haulerPredicate");
const { cargoParkOf, resumePark, cargoParkWrite } = require("./cargoParkGuard");

// Members haul courier contracts assigned to the corp (step 2 phase 7,
// chosen on 2026-11-09). Anyone, the CEO for one, can make a
// courier contract available to the corp; a free Hauler pilot (the
// industrialist's Hauler sub) accepts it as a personal contract through raw's
// own contract service, "flies" it for the trip time, puts the package in its
// hangar at the destination and completes it. Couriers are flown by Hauler
// pilots only: each takes the package in whichever of its ships has a cargo
// hold big enough (deps.bestCargoOf), boards that ship for the trip and goes
// back to its previous active ship on delivery (deps.setActiveHull). Raw handles the escrow, the package,
// collateral and reward: collateral comes from the member's wallet and the
// reward goes to it, as for a player.
//
// Corp-issued couriers (the corp hauling its own goods) wait for a raw fix:
// raw refuses a courier from a corp hangar at an NPC station.
//
// Raw has no flight check: the package is moved to the destination with a
// keyed item move once the trip time has passed (TRIP_BASE_MS plus
// TRIP_PER_JUMP_MS a jump, start to end).
//
// Each haul goes through recorded stages, saved at /couriers/<corp>/<contract>:
//
//   accepting   saved before raw's accept; a restart reads the contract
//   travelling  accepted; waits for arriveAtMs
//   delivering  the package is moved (keyed), then raw completes the contract
//
// A contract this member cannot take (too big for its ships' holds, collateral over
// its wallet) is shown on the Plans page, with the reason.
//
// The pilot is held in the member ledger (lib/members/memberLedger, kind
// "courier", ref "courier:<contractID>") from before the haul is saved until
// it is finished; only a pilot the ledger calls free takes a contract.
//
// On the work queue (lib/jobs/workQueue, work queue step 2): given deps.queue
// this module registers a "courier" consumer and its tick only advances the
// hauls in flight and publishes the open contracts as orders; the corp pass
// (lib/jobs/industryWorker) then runs the queue's one dispatcher for every
// type, which hands them to free Haulers. Without a queue,
// tick hands them out itself (the same check and start code).

const STATUS_OUTSTANDING = 0;
const STATUS_IN_PROGRESS = 1;
const STATUS_FINISHED = 4;
const STATUS_FAILED = 7;
const TYPE_COURIER = 3;
const HANGAR_FLAG = 4;
const TRIP_BASE_MS = 2 * 60 * 1000;
const TRIP_PER_JUMP_MS = 60 * 1000;
const MAX_LOG = 5;
const MAX_BLOCKED = 5;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createCouriers(deps = {}) {
  // deps.bestCargoOf(member, volume, corporationID) -> { hullID, typeID, name,
  // m3 } or null: the member's ship that holds the package (the corp id tells
  // where a corp-owned hull stands, in the corp's office).
  const { contracts, standIn, readMembers, moveItem, getItem, jumps, walletBalance, bestCargoOf, repo, table } = deps;
  for (const [name, value] of Object.entries({ contracts, standIn, readMembers, moveItem, getItem, jumps, walletBalance, bestCargoOf, repo, table })) {
    if (!value) throw new TypeError(`createCouriers requires ${name}`);
  }
  // (memberID, hullID, expectedHullID) -> { success, errorMsg }; optional.
  const setActiveHull = typeof deps.setActiveHull === "function" ? deps.setActiveHull : null;
  // (corporationID, fromSystemID, toSystemID) -> { jumps, detoured } | null:
  // the danger-aware trip (playerCorpDanger's reds); optional.
  const planTrip = typeof deps.planTrip === "function" ? deps.planTrip : null;
  // ({ characterID, corporationID, solarSystemID, key }) -> { success, errorMsg }:
  // the member's ship loss (73c), booked once under the trip's key; optional
  // (without it a lost trip still ends, it just books nothing).
  const recordLoss = typeof deps.recordLoss === "function" ? deps.recordLoss : null;
  // (itemID) -> { success } : removes the lost package so it can never be
  // delivered (73c); optional, a missing one only warns.
  const destroyItem = typeof deps.destroyItem === "function" ? deps.destroyItem : null;
  // (characterID) -> { key } | null: the member's last booked loss (73c). The
  // key check makes a replayed settle a no-op for any downtime, not only while
  // the member is still podded; optional (without it, the PODDED refusal is the
  // only guard).
  const lastLossOf = typeof deps.lastLossOf === "function" ? deps.lastLossOf : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // The member ledger; one of its own over the same table when none is given.
  const ledger = deps.ledger || createMemberLedger({ repo, table, now, log });
  const stationName = typeof deps.stationName === "function" ? deps.stationName : (id) => `station ${id}`;
  const errorText = typeof deps.errorText === "function" ? deps.errorText : (error) => error.message;
  const queue = deps.queue || null;
  const blocked = new Map(); // corpID -> [{ contractID, text }] (without a queue)
  // Item 87 P1 (owner Q6): the flight is the truth for a hauler trip.
  // flightTrip(request) -> { startedAtMs, arriveAtMs, flightID } | null |
  // { success: false }: the member's mover was dispatched on the legal route
  // and its own ETA is the trip's arrival. Without it (no flight, switch off)
  // the old TRIP_BASE_MS clock stands, byte for byte.
  const flightTrip = typeof deps.flightTrip === "function" ? deps.flightTrip : null;
  // Item 87 R12: heldByOp(memberID) -> true when a corp operation holds the
  // member; such a Hauler is never given a haul (the planner takes another).
  const heldByOp = typeof deps.heldByOp === "function" ? deps.heldByOp : () => false;

  // The moment the contract must be done (C97): the accepted contract's own deadline, else its expiry; 0 = none known.
  const deadlineOf = (contract) => toPositiveInt(contract && contract.deadlineMs, 0) || toPositiveInt(contract && contract.dateExpiredMs, 0);

  // The trip's departure: the flight's plan when one was made, else null.
  function departureOf(haul, contract) {
    if (!flightTrip) return null;
    let planned = null;
    try {
      planned = flightTrip({
        characterID: toPositiveInt(haul.memberID, 0),
        kind: "courier",
        contractID: toPositiveInt(contract && contract.contractID, 0) || haul.contractID,
        fromSystemID: toPositiveInt(contract && contract.startSolarSystemID, 0),
        fromStationID: toPositiveInt(contract && contract.startStationID, 0),
        toSystemID: toPositiveInt(contract && contract.endSolarSystemID, 0),
        toStationID: toPositiveInt(contract && contract.endStationID, 0),
        ownerID: refOf(haul.contractID),
        deadlineMs: deadlineOf(contract),
      });
    } catch (error) {
      warn(`corp=${haul && haul.contractID} flight trip failed, using the trip clock: ${errorText(error)}`);
      planned = null;
    }
    if (planned && planned.success !== false) {
      // The mover's planTrip answers { success: true, data: { arriveAtMs } };
      // an adapter that answers the trip flat is read too. The ETA must be
      // readable or the caller keeps its old clock.
      const trip = planned.data && Number(planned.data.arriveAtMs) > 0 ? planned.data : planned;
      if (Number(trip.arriveAtMs) > 0) return trip;
    }
    if (planned && planned.success === false) warn(`corp=${haul && haul.contractID} flight trip refused (${planned.errorMsg}); using the trip clock`);
    return null;
  }

  // The travelling record: the flight's ETA when the mover flew, the danger
  // trip clock (v4 tripPlan) otherwise (a member already flying, an op, a
  // lost hull).
  function travellingOf(corpID, haul, contract) {
    const departed = departureOf(haul, contract);
    if (departed) {
      return { ...haul, stage: "travelling", flightID: departed.flightID || null,
        flightStartedAtMs: Number(departed.startedAtMs) || now(), arriveAtMs: Number(departed.arriveAtMs) };
    }
    const trip = tripPlan(corpID, contract);
    return { ...haul, stage: "travelling", arriveAtMs: now() + trip.ms, tripJumps: trip.jumps };
  }

  function warn(message) {
    if (log) log.warn(`[couriers] ${message}`);
  }

  const pathOf = (corpID, contractID) => `/couriers/${corpID}/${contractID}`;
  const refOf = (contractID) => `courier:${contractID}`;
  // Refusals from recordLoss that mean the member's ship is already gone: the
  // loss was booked (under this or another key) and must not be booked twice.
  const HULL_ALREADY_GONE = new Set(["PLAYER_CORP_MEMBER_PODDED", "PLAYER_CORP_MEMBER_NO_SHIP"]);

  function read(path) {
    const result = repo.read(table, path);
    return result && result.success ? result.data : null;
  }

  function hauls(corpID) {
    const data = read(`/couriers/${corpID}`) || {};
    return Object.values(data).filter((entry) => entry && entry.contractID);
  }

  function save(corpID, haul) {
    repo.write(table, pathOf(corpID, haul.contractID), haul);
  }

  // The member boards the hull it hauls in (idempotent). A refusal is only
  // a warning: the trip goes on.
  function board(haul) {
    if (!haul.hullID || !setActiveHull) return;
    let result = null;
    try {
      result = setActiveHull(haul.memberID, haul.hullID);
    } catch (error) {
      result = { success: false, errorMsg: error.message };
    }
    if (result && result.success === false) {
      warn(`member ${haul.memberID} could not board ${haul.hullName || haul.hullID}: ${result.errorMsg}`);
    }
  }

  function finish(corpID, haul, outcome) {
    // back to the previous active ship, only when the hauled
    // hull is still the active one (a no-op when it was never boarded).
    if (haul.hullID && setActiveHull) {
      const leave = (previousID) => {
        try {
          return setActiveHull(haul.memberID, previousID, haul.hullID);
        } catch (error) {
          return { success: false, errorMsg: error.message };
        }
      };
      let result = leave(haul.previousHullID || null);
      // The previous ship went back to the corp while the courier flew: the
      // best ship the member can fly instead.
      if (result && result.success === false && haul.previousHullID && result.errorMsg === "PLAYER_CORP_MEMBER_NO_SHIP") {
        result = leave(null);
      }
      if (result && result.success === false) {
        warn(`member ${haul.memberID} could not leave ${haul.hullName || haul.hullID}: ${result.errorMsg}`);
      }
    }
    if (outcome === "delivered") {
      // Member history (lib/stats/statsHooks): never throws.
      statsHooks.recordHaul(corpID, haul.memberID, { m3: haul.volume, reward: haul.reward, place: stationName(haul.endStationID) });
    }
    repo.remove(table, pathOf(corpID, haul.contractID));
    ledger.release(corpID, haul.memberID, refOf(haul.contractID));
    const history = (read(`/courierLog/${corpID}`) || {}).lines || [];
    history.unshift({ contractID: haul.contractID, memberID: haul.memberID, endStationID: haul.endStationID,
      reward: haul.reward, outcome, atMs: now() });
    repo.write(table, `/courierLog/${corpID}`, { lines: history.slice(0, MAX_LOG) });
  }

  function haulOf(corpID, memberID) {
    return hauls(corpID).find((haul) => haul.memberID === memberID) || null;
  }

  // 73c: the haul's own hull by itemID, never the member's active hull: when
  // board() was refused the previous ship is still the active one. known=false
  // when the haul records no hull; known with itemID 0 when it left the hangar.
  function hullItemOf(corpID, haul) {
    const hullID = haul && haul.hullID;
    if (!hullID) return { known: false, itemID: 0 };
    const memberID = toPositiveInt(haul.memberID, 0);
    const member = (readMembers(corpID) || []).find((entry) => toPositiveInt(entry.memberID, 0) === memberID);
    const hull = member && Array.isArray(member.hulls) ? member.hulls.find((entry) => entry.hullID === hullID) : null;
    return hull ? { known: true, itemID: toPositiveInt(hull.itemID, 0) } : { known: true, itemID: 0 };
  }

  // A red system on the contract's way is avoided only when the detour still
  // fits the contract's own time (deadlineOf); a contract never waits: with
  // no fitting detour it goes anyway (the collateral is the risk). `tripJumps`
  // is recorded when the trip starts, so a restart and the presence replay
  // measure the same trip.
  function tripPlan(corpID, contract) {
    const from = toPositiveInt(contract.startSolarSystemID, 0);
    const to = toPositiveInt(contract.endSolarSystemID, 0);
    let count = jumps(from, to);
    if (!(Number.isFinite(count) && count > 0)) count = 0;
    let chosen = count;
    if (planTrip && from && to) {
      try {
        const planned = planTrip(corpID, from, to);
        const detourJumps = planned && Number.isFinite(Number(planned.jumps)) ? Number(planned.jumps) : NaN;
        if (planned && planned.detoured && detourJumps >= 0) {
          const detourMs = TRIP_BASE_MS + TRIP_PER_JUMP_MS * detourJumps;
          const deadlineMs = deadlineOf(contract);
          if (!deadlineMs || now() + detourMs <= deadlineMs) chosen = detourJumps;
        }
      } catch (error) {
        warn(`corp=${corpID} danger trip ${from}->${to} unreadable: ${errorText(error)}`);
      }
    }
    return { ms: TRIP_BASE_MS + TRIP_PER_JUMP_MS * chosen, jumps: chosen };
  }

  function tripMs(contract, tripJumps = null) {
    const recorded = Number.isFinite(Number(tripJumps)) && Number(tripJumps) >= 0 ? Number(tripJumps) : null;
    const count = recorded !== null ? recorded : jumps(contract.startSolarSystemID, contract.endSolarSystemID);
    return TRIP_BASE_MS + TRIP_PER_JUMP_MS * (Number.isFinite(count) && count > 0 ? count : 0);
  }

  function session(memberID, stationID) {
    return standIn.sessionFor(memberID, { roles: 0n, stationID });
  }

  // The one hull loss a killed haul books under its own key: a replay finds
  // the member's lastLoss already carrying it. The hauled hull by its own
  // itemID, never the member's active hull, which is a different ship when
  // board() was refused (FINAL-73c F5).
  function bookHullLoss(corpID, haul, systemID = null) {
    const key = refOf(haul.contractID);
    const characterID = toPositiveInt(haul.memberID, 0);
    const already = lastLossOf && characterID ? lastLossOf(characterID) : null;
    if (!recordLoss || !characterID || (already && String(already.key || "") === key)) return;
    const haulHull = hullItemOf(corpID, haul);
    if (haulHull.known && !haulHull.itemID) {
      warn(`corp=${corpID} member=${characterID} lost haul ${haul.contractID}: hull ${haul.hullID || "?"} is not in its hangar; loss not booked`);
      return;
    }
    const lost = recordLoss({ characterID, corporationID: corpID,
      solarSystemID: toPositiveInt(systemID, 0) || toPositiveInt(haul.lostSystemID, 0) || null, key,
      ...(haulHull.itemID ? { hullItemID: haulHull.itemID } : {}) });
    if (lost && lost.success === false && !HULL_ALREADY_GONE.has(lost.errorMsg)) {
      warn(`corp=${corpID} member=${characterID} lost haul ${haul.contractID} not booked: ${lost.errorMsg}`);
    }
  }

  // 73c: the drawn hull of a travelling haul was destroyed (playerCorpHaul
  // Presence reports it with the trip's key). One durable marker on the haul's
  // own record: advance below settles the trip as lost, and a restart between
  // the kill and the settle still finds it. The loss key is the trip's key.
  // A PARKED trip (BC2 iv) books the hull only and stays open; its wrap is
  // with the parked trip, not in the lost hull.
  function markLost(corporationID, contractRef, info = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const contractID = toPositiveInt(String(contractRef || "").replace(/^courier:/, ""), 0);
    const haul = contractID ? read(pathOf(corpID, contractID)) : null;
    if (!haul || !haul.contractID) return { success: false, errorMsg: "COURIER_HAUL_NOT_FOUND" };
    if (haul.lostAtMs) return { success: true, replayed: true };
    if (haul.stage !== "travelling") return { success: false, errorMsg: "COURIER_NOT_TRAVELLING" };
    const systemID = toPositiveInt(info.systemID, 0) || null;
    // BC2(iv) (design, binding): a hull lost while its cargo is PARKED books
    // the hull loss only; the wrap stays with the parked trip and the trip is
    // NOT settled lost - it resumes and delivers once later (R1).
    const park = cargoParkOf(haul.memberID, haul.contractID);
    if (park) {
      if (haul.hullLostAtMs) return { success: true, replayed: true };
      bookHullLoss(corpID, haul, systemID);
      save(corpID, { ...haul, hullLostAtMs: Number(info.atMs) || now(), ...(systemID ? { hullLostSystemID: systemID } : {}) });
      return { success: true, data: { key: refOf(haul.contractID), parked: true } };
    }
    save(corpID, { ...haul, lostAtMs: Number(info.atMs) || now(), lostSystemID: systemID });
    return { success: true, data: { key: refOf(haul.contractID) } };
  }

  // 73c: ends a killed haul through its own settle: one loss under the trip
  // key, the contract failed the raw way (the member is its acceptor, so raw
  // destroys the package contents in escrow and settles collateral/reward to
  // the issuer), then the usual finish (ledger, hull). A settle replayed after
  // any downtime is a no-op: the member's lastLoss already carries the key.
  async function settleLost(corpID, haul) {
    const characterID = toPositiveInt(haul.memberID, 0);
    bookHullLoss(corpID, haul);
    // The package is lost with the ship. Raw's fail-courier leg decides on the
    // wrap AT CALL TIME: wrap present -> the escrowed contents go to the
    // acceptor (contractRuntimeState.js:3632-3661, the member - the bug fix1
    // found); wrap gone -> raw's packageDestroyed path destroys them. So the
    // wrap is removed FIRST and the contract failed only once it is gone.
    const contract = contracts.get(haul.contractID);
    const wrapID = toPositiveInt(contract && contract.plasticWrapItemID, 0);
    let packageGone = !wrapID;
    if (wrapID && destroyItem) {
      const wrap = getItem(wrapID);
      if (!wrap) {
        packageGone = true;
      } else {
        const destroyed = destroyItem(wrapID);
        if (destroyed && destroyed.success === true) packageGone = true;
        else warn(`corp=${corpID} contract ${haul.contractID}: lost package ${wrapID} not removed: ${(destroyed && destroyed.errorMsg) || "unknown"}`);
      }
    }
    if (!packageGone) {
      // Never fail with the wrap in place: raw decides on the wrap at call time
      // (contractRuntimeState.js:3632-3661) and would hand the contents to the
      // member. A store error here leaves the contract in progress; the
      // contents stay in the issuer's escrow, and a later issuer fail still
      // sees the wrap and hands them to the member - a rare store-error case,
      // and no money is doubled (raw's own terminal legs settle once).
      warn(`corp=${corpID} contract ${haul.contractID}: left in progress (package not removed); a later issuer fail would hand the contents to the member`);
    } else if (contract && Number(contract.status) === STATUS_IN_PROGRESS && typeof contracts.fail === "function") {
      const standing = session(characterID, toPositiveInt(contract.startStationID, 0));
      if (standing && standing.success) {
        try {
          await contracts.fail(standing.data.session, haul.contractID);
        } catch (error) {
          warn(`corp=${corpID} contract ${haul.contractID}: fail refused: ${errorText(error)}`);
        }
        const failed = contracts.get(haul.contractID);
        if (!failed || Number(failed.status) !== STATUS_FAILED) {
          warn(`corp=${corpID} contract ${haul.contractID}: not failed (status ${failed ? failed.status : "gone"})`);
        }
      } else {
        warn(`corp=${corpID} member=${characterID}: no stand-in session to fail contract ${haul.contractID}`);
      }
    }
    finish(corpID, haul, "lost");
  }

  async function advance(corpID, haul) {
    // v4 cargo park (coord contract): a parked trip is PAUSED before anything
    // else, including the 73c lost settle - its wrap is parked, not destroyed.
    const park = cargoParkOf(haul.memberID, haul.contractID);
    if (park) {
      const written = cargoParkWrite(haul, park, now());
      if (written) save(corpID, written);
      return;
    }
    if (haul.cargoPark) {
      resumePark(haul.memberID, haul.contractID, haul.cargoPark);
      const { cargoPark, ...rest } = haul;
      save(corpID, rest);
      haul = rest;
    }
    // 73c: a hull reported lost ends the trip through this settle, not its clock.
    if (haul.lostAtMs) {
      await settleLost(corpID, haul);
      return;
    }
    const contract = contracts.get(haul.contractID);
    if (!contract) {
      finish(corpID, haul, "gone");
      return;
    }
    const status = Number(contract.status);
    if (status === STATUS_FINISHED && toPositiveInt(contract.acceptorID, 0) === haul.memberID) {
      finish(corpID, haul, "delivered");
      return;
    }
    if (haul.stage === "accepting") {
      if (status === STATUS_IN_PROGRESS && toPositiveInt(contract.acceptorID, 0) === haul.memberID) {
        board(haul);
        save(corpID, travellingOf(corpID, haul, contract));
        return;
      }
      if (status !== STATUS_OUTSTANDING) {
        finish(corpID, haul, "taken");
        return;
      }
      const standing = session(haul.memberID, contract.startStationID);
      if (!standing.success) {
        finish(corpID, haul, standing.errorMsg);
        return;
      }
      try {
        await contracts.accept(standing.data.session, haul.contractID);
      } catch (error) {
        warn(`corp=${corpID} member=${haul.memberID} could not accept ${haul.contractID}: ${errorText(error)}`);
        finish(corpID, haul, `refused: ${errorText(error)}`);
        return;
      }
      const accepted = contracts.get(haul.contractID);
      if (accepted && Number(accepted.status) === STATUS_IN_PROGRESS && toPositiveInt(accepted.acceptorID, 0) === haul.memberID) {
        board(haul);
        save(corpID, travellingOf(corpID, haul, accepted));
      }
      return;
    }
    if (status !== STATUS_IN_PROGRESS || toPositiveInt(contract.acceptorID, 0) !== haul.memberID) {
      finish(corpID, haul, "failed");
      return;
    }
    if (haul.stage === "travelling") {
      if (now() < Number(haul.arriveAtMs || 0)) return;
      haul = { ...haul, stage: "delivering" };
      save(corpID, haul);
    }
    // delivering: the package into the member's hangar at the destination,
    // then raw completes the contract.
    const wrapID = toPositiveInt(contract.plasticWrapItemID, 0);
    const wrap = wrapID ? getItem(wrapID) : null;
    if (!wrap) {
      finish(corpID, haul, "no package");
      return;
    }
    if (toPositiveInt(wrap.locationID, 0) !== haul.endStationID) {
      const moved = moveItem({ itemID: wrapID, ownerID: haul.memberID, locationID: haul.endStationID, flagID: HANGAR_FLAG,
        key: `dcourier:${haul.contractID}:deliver` });
      if (!moved || moved.success !== true) {
        warn(`corp=${corpID} contract ${haul.contractID}: package not moved: ${(moved && moved.errorMsg) || "unknown"}`);
        return;
      }
    }
    const standing = session(haul.memberID, haul.endStationID);
    if (!standing.success) return;
    try {
      await contracts.complete(standing.data.session, haul.contractID);
    } catch (error) {
      warn(`corp=${corpID} contract ${haul.contractID}: completion refused: ${errorText(error)}`);
      return;
    }
    const done = contracts.get(haul.contractID);
    if (done && Number(done.status) === STATUS_FINISHED) finish(corpID, haul, "delivered");
  }

  // Free Hauler pilots, docked at home with a ship, holding nothing in the ledger.
  function freeHaulers(corpID) {
    const held = new Set(ledger.list(corpID).map((entry) => entry.memberID));
    return (readMembers(corpID) || []).filter((member) => countsAsHauler(member) &&
      member.docked !== false && Array.isArray(member.hulls) && member.hulls.length > 0 &&
      !held.has(toPositiveInt(member.memberID, 0)) && !heldByOp(toPositiveInt(member.memberID, 0)));
  }

  // Whether a courier flies the member's ship now (a ship on a haul is not
  // given back or switched away from).
  function isFlying(corporationID, memberID, hullID) {
    const haul = haulOf(toPositiveInt(corporationID, 0), toPositiveInt(memberID, 0));
    return Boolean(haul && haul.hullID && haul.hullID === hullID);
  }

  function openContracts(corpID) {
    const nowMs = now();
    return (contracts.listOpenForCorp(corpID) || []).filter((contract) => Number(contract.type) === TYPE_COURIER &&
      Number(contract.status) === STATUS_OUTSTANDING && !(Number(contract.dateExpiredMs) <= nowMs));
  }

  // Whether the member can take the open contract: { skip } (the issuer's own
  // contract), { noHold } (no ship of its holds the package), { lowWallet }
  // (collateral over its wallet) or { ship } (the hull that holds it).
  function check(corpID, contract, member) {
    if (member.memberID === toPositiveInt(contract.issuerID, 0)) return { skip: true };
    const ship = bestCargoOf(member, Number(contract.volume) || 0, corpID);
    if (!ship) return { noHold: true };
    if ((Number(walletBalance(member.memberID)) || 0) < (Number(contract.collateral) || 0)) return { lowWallet: true };
    return { ship };
  }

  function blockedText(contract, why) {
    const where = `${stationName(contract.startStationID)} to ${stationName(contract.endStationID)}`;
    return why === "noHold"
      ? `Courier ${where} (${Math.round(Number(contract.volume) || 0).toLocaleString("en-US")} m3): no free Hauler's hull holds it`
      : `Courier ${where}: collateral ${Math.round(Number(contract.collateral) || 0).toLocaleString("en-US")} ISK is more than any free Hauler has`;
  }

  // The member takes the contract: the ledger claim (a no-op when the queue's
  // dispatcher made it) and the haul saved as "accepting", before eve.js is
  // asked to accept. { success, errorMsg, haul }.
  function begin(corpID, contract, member, ship) {
    const contractID = toPositiveInt(contract.contractID, 0);
    const held = ledger.claim(corpID, member.memberID, { kind: "courier", ref: refOf(contractID), label: `Courier to ${stationName(contract.endStationID)}` });
    if (!held.success) {
      warn(`corp=${corpID} member=${member.memberID} not held for contract ${contractID}: ${held.errorMsg}`);
      return { success: false, errorMsg: held.errorMsg };
    }
    const haul = {
      contractID, memberID: member.memberID, stage: "accepting", startedAtMs: now(),
      startStationID: toPositiveInt(contract.startStationID, 0), endStationID: toPositiveInt(contract.endStationID, 0),
      reward: Number(contract.reward) || 0, volume: Number(contract.volume) || 0,
      hullID: ship.hullID, hullTypeID: toPositiveInt(ship.typeID, 0) || null, hullName: ship.name || null, previousHullID: member.activeHullID || null,
    };
    save(corpID, haul);
    return { success: true, haul };
  }

  // Hands the open contracts to free Hauler pilots (without a queue). A pilot
  // the ledger refuses is passed over for the next one that fits, not for the
  // whole contract.
  function take(corpID) {
    const taken = new Set(hauls(corpID).map((haul) => haul.contractID));
    const free = freeHaulers(corpID);
    const lines = [];
    // Best reward first.
    const open = openContracts(corpID).filter((contract) => !taken.has(toPositiveInt(contract.contractID, 0)))
      .sort((a, b) => (Number(b.reward) || 0) - (Number(a.reward) || 0));
    for (const contract of open) {
      // The first free member whose ship holds it and whose wallet covers the
      // collateral; the hold is only worked out until one is found.
      let anyFits = false;
      let started = false;
      let refused = false;
      for (const member of [...free]) {
        const found = check(corpID, contract, member);
        if (found.skip || found.noHold) continue;
        anyFits = true;
        if (found.lowWallet) continue;
        free.splice(free.indexOf(member), 1);
        if (begin(corpID, contract, member, found.ship).success) {
          started = true;
          break;
        }
        refused = true;
      }
      if (started || refused) continue;
      if (!free.length) break; // nobody free: not a blocker, just busy
      lines.push({ contractID: toPositiveInt(contract.contractID, 0), text: blockedText(contract, anyFits ? "lowWallet" : "noHold") });
    }
    blocked.set(corpID, lines.slice(0, MAX_BLOCKED));
  }

  // A short reason for the order: how much it carries and where to.
  function reasonOf(contract) {
    const m3 = Number(contract.volume) || 0;
    const shown = m3 >= 100 ? Math.round(m3) : Math.max(0.1, Math.round(m3 * 10) / 10);
    return m3 > 0 ? `${shown.toLocaleString("en-US")} m3 to ${stationName(contract.endStationID)}` : `contract to ${stationName(contract.endStationID)}`;
  }

  // The open contracts as the orders the queue should hold (work queue 3.2,
  // priority normal; the queue stamps when it first saw each). A contract a
  // pilot has taken (a haul record exists) is not listed.
  function publish(corpID) {
    if (!queue) return;
    const taken = new Set(hauls(corpID).map((haul) => haul.contractID));
    const orders = openContracts(corpID).filter((contract) => !taken.has(toPositiveInt(contract.contractID, 0))).map((contract) => ({
      orderID: `courier:${toPositiveInt(contract.contractID, 0)}`,
      type: "courier",
      label: `Courier to ${stationName(contract.endStationID)}`,
      priority: "normal",
      reason: reasonOf(contract),
      needs: { roles: ["hauler"] },
      payload: { contractID: toPositiveInt(contract.contractID, 0) },
    }));
    queue.publish(corpID, "couriers", orders);
  }

  const contractIDOf = (order) => toPositiveInt(order.payload && order.payload.contractID, 0);

  // The contract behind an order while it is still open for a pilot.
  function openOf(corpID, order) {
    const contract = contracts.get(contractIDOf(order));
    return contract && Number(contract.type) === TYPE_COURIER && Number(contract.status) === STATUS_OUTSTANDING &&
      Number(contract.assigneeID) === corpID && !(Number(contract.dateExpiredMs) <= now()) ? contract : null;
  }

  if (queue) {
    queue.consumer({
      type: "courier",
      roles: ["hauler"],
      kind: "courier",
      // The ref this module reports to the ledger.
      hold: (corpID, order) => ({ kind: "courier", ref: refOf(contractIDOf(order)), label: order.label }),
      fit: (corpID, order, member) => {
        const contract = openOf(corpID, order);
        if (!contract) return null;
        if (!(countsAsHauler(member) && Array.isArray(member.hulls) && member.hulls.length > 0)) return null;
        const found = check(corpID, contract, member);
        if (found.skip) return null;
        // A hull that holds it but too little ISK came closer, as the pass without a queue reports.
        if (found.noHold) return { blocked: blockedText(contract, "noHold"), closeness: 0 };
        if (found.lowWallet) return { blocked: blockedText(contract, "lowWallet"), closeness: 1 };
        return { cost: 0, data: found.ship };
      },
      start: async (corpID, order, member, ship) => {
        const contract = openOf(corpID, order);
        if (!contract) return { success: false, errorMsg: "CONTRACT_GONE" };
        const began = begin(corpID, contract, member, ship);
        if (!began.success) return began;
        // As the pass always did: ask eve.js to accept right away.
        try {
          await advance(corpID, began.haul);
        } catch (error) {
          warn(`corp=${corpID} contract ${began.haul.contractID} stage failed: ${error.message}`);
        }
        // Refused or taken meanwhile: the record is gone and so is the hold.
        return haulOf(corpID, member.memberID)
          ? { success: true, ref: pathOf(corpID, began.haul.contractID) }
          : { success: false, errorMsg: "COURIER_NOT_ACCEPTED" };
      },
      // Done when the haul record is gone (delivered, failed, refused, taken).
      finished: (corpID, order) => !hauls(corpID).some((haul) => haul.contractID === contractIDOf(order)),
    });
  }

  // One pass for a corp. Never throws.
  async function tick(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !standIn.available) return;
    try {
      for (const haul of hauls(corpID)) {
        try {
          await advance(corpID, haul);
        } catch (error) {
          warn(`corp=${corpID} contract ${haul.contractID} stage failed: ${error.message}`);
        }
      }
      if (queue) {
        publish(corpID);
        return;
      }
      take(corpID);
      for (const haul of hauls(corpID).filter((entry) => entry.stage === "accepting")) {
        try {
          await advance(corpID, haul);
        } catch (error) {
          warn(`corp=${corpID} contract ${haul.contractID} stage failed: ${error.message}`);
        }
      }
    } catch (error) {
      warn(`corp=${corpID} courier pass failed: ${error.message}`);
    }
  }

  // What no pilot could take in the queue's last pass: the reasons this module gave.
  function queueBlocked(corpID) {
    return queue.describe(corpID).orders
      .filter((order) => order.type === "courier" && order.state === "open" && /^Courier /.test(order.blockedBy || ""))
      .map((order) => ({ contractID: toPositiveInt(order.orderID.slice("courier:".length), 0), text: order.blockedBy }))
      .slice(0, MAX_BLOCKED);
  }

  // For the Plans page: hauls under way, recent ones, and what no one can take.
  function describe(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const nowMs = now();
    return {
      active: hauls(corpID).map((haul) => ({
        contractID: haul.contractID, memberID: haul.memberID, stage: haul.stage,
        to: stationName(haul.endStationID), reward: haul.reward, ship: haul.hullName || null,
        secondsLeft: haul.stage === "travelling" ? Math.max(0, Math.round((Number(haul.arriveAtMs) - nowMs) / 1000)) : null,
      })),
      recent: ((read(`/courierLog/${corpID}`) || {}).lines || []).map((line) => ({ ...line, to: stationName(line.endStationID) })),
      blocked: queue ? queueBlocked(corpID) : blocked.get(corpID) || [],
    };
  }

  // What a member is doing for the corp, for its idle-work note, or null.
  function describeMember(corporationID, memberID) {
    const haul = haulOf(toPositiveInt(corporationID, 0), toPositiveInt(memberID, 0));
    return haul ? `hauling a courier contract to ${stationName(haul.endStationID)}${haul.hullName ? ` in ${haul.hullName}` : ""}` : null;
  }

  function isHauling(corporationID, memberID) {
    return Boolean(haulOf(toPositiveInt(corporationID, 0), toPositiveInt(memberID, 0)));
  }

  // The pilots the hauls hold, for the ledger's reconcile.
  function active(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    return hauls(corpID).map((haul) => ({
      memberID: toPositiveInt(haul.memberID, 0), kind: "courier", ref: refOf(haul.contractID), label: `Courier to ${stationName(haul.endStationID)}`,
    }));
  }

  // b34 hauling in view: the hauls on the road, read-only. The saved arrival
  // is the clock; the start is the arrival less the trip's own length.
  function trips(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const out = [];
    for (const haul of hauls(corpID)) {
      if (haul.stage !== "travelling" || haul.lostAtMs) continue;
      const contract = contracts.get(haul.contractID);
      if (!contract) continue;
      const arriveAtMs = Number(haul.arriveAtMs) || 0;
      out.push({
        key: refOf(haul.contractID), kind: "courier", corporationID: corpID, characterID: toPositiveInt(haul.memberID, 0),
        hullID: haul.hullID || null, hullTypeID: toPositiveInt(haul.hullTypeID, 0),
        fromSystemID: toPositiveInt(contract.startSolarSystemID, 0), toSystemID: toPositiveInt(contract.endSolarSystemID, 0),
        // Item 87: a flown trip started when its flight did; the old records
        // back-compute it from the recorded trip clock.
        startedAtMs: toPositiveInt(haul.flightStartedAtMs, 0) || arriveAtMs - tripMs(contract, haul.tripJumps), arriveAtMs,
      });
    }
    return out;
  }

  ledger.registerSource("couriers", active, ["courier"]);

  return Object.freeze({ active, describe, describeMember, isFlying, isHauling, markLost, tick, trips });
}

module.exports = { TRIP_BASE_MS, TRIP_PER_JUMP_MS, createCouriers };
