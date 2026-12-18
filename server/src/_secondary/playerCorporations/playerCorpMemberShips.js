"use strict";

// Where a player corporation member is based and what it flies.
//
// A member is based at its home station, the corp HQ, and keeps a hangar
// there. The hangar is a list on the member row: ships the member took from
// the corp hangar and fitted itself (real items it owns, by item ID; dynamicCorp
// ship orders), hulls the CEO issued before ship orders (real items still
// owned by the corporation) and older virtual hulls (bought from LU stock or
// brought along; no item). One hull is active: raw eve.js cannot keep a
// synthetic pilot's active ship, so it is kept here.
//
// Members move only on deadlines, never per tick: when the HQ moves they
// relocate over a few windows, and a member whose ship is lost flies its pod
// home. One deadline queue holds every arrival and one timer waits on its head.
//
// dynamicCorp work trips (work queue phase 2, P2-1b; lib/members/workTrips):
// startMove flies a docked member to a station with a trip marker on its row
// (workTrip: { ref, stationID, solarSystemID, base, leg }), and back to the
// base it left on the trip's return leg. While the marker is on the row
// followHome keeps the member headed where the trip goes (no relocation or
// pickup turns it around), and placement still counts it at its base; the
// marker goes when it lands back there. Without a trip, startMove is a plain
// move (relocations on the work queue, P2-4).
//
// dynamicCorp ship kits on the work queue (work queue phase 2, P2-3): with
// deps.queue (the queue, or () -> the queue or null) the review still places,
// replaces and drops orders, but a kit is taken at the hub, and a pickup trip
// starts, only when the queue hands the member its `kit:<characterID>` order
// (kitOrders, kitFit, kitStart, kitFinished; registerKitWork wires them). A
// trip the queue started carries on as before: the kit is taken when the
// member reviews at the hub, and the hold goes when the order closes or the
// trip gives up. Without a queue nothing changes.
//
// dynamicCorp relocations on the work queue (work queue phase 2, P2-4): with
// deps.queue a docked member whose base moved is a `relocate:<characterID>`
// order (relocationOrders, relocationFit, relocationStart,
// relocationFinished; registerRelocationWork wires them). The dispatcher
// claims relocate:<characterID> and startMove flies the member with
// movement.relocate on its row; the hold lasts the whole flight and goes when
// it lands. followHome then only retargets a member already travelling (a
// relocation, a pod, a pickup trip's way home); it starts no relocation
// itself. Center hauls' relocate (a Hauler living where it delivered) stays
// instant. Without a queue nothing changes.
//
// a Hauler pilot (lib/careers/occupations ownShips) flies only
// its Hauler ships, one per fit of the step it has reached, never its
// occupation's own ship. Its old ships go back once the step is complete.

const { hasVariants, ownsShips, ownShipsSubOf } = require("./careers/occupations");
const { flightRequirements, heldIndexOf } = require("./careers/rungSkills");
const { createWalletCaps } = require("./playerCorpWalletCap");
const { rungOfHull, stepsOf, variantFittingID, variantStep } = require("./careers/corpLadders");

const MEMBER_STATE_DOCKED = "docked";
const MEMBER_STATE_RELOCATING = "relocating";
const MEMBER_STATE_PODDED = "podded";
const HULL_SOURCE_PURCHASED = "purchased";
const HULL_SOURCE_CORP = "corp";
// A veteran's own hull it joined with, and the starter program's gift. Both
// belong to the member, like a purchase.
const HULL_SOURCE_BROUGHT = "brought";
const HULL_SOURCE_STARTER = "starter";
// a ship the member took from the corp hangar through a ship
// order and fitted: a real item the member owns.
const HULL_SOURCE_ISSUED = "issued";
// dynamicCorp "second": a branch's ship beside the member's own (a logistics
// pilot's salvage ship; lib/careers/occupations SUB_OCCUPATIONS). "refit":
// a step up on the hull the member already flies, with a new fit: the member
// strips its ship, takes the new modules and fits them (ladders from names,
// phase 4).
const SHIP_ORDER_KINDS = Object.freeze(["replacement", "starter", "upgrade", "second", "refit"]);

// The background simulation's settlement window (Phase 5 wakes members every
// 15 to 30 minutes). Relocation spreads members across the first few windows.
const WINDOW_MS = 15 * 60 * 1000;
const RELOCATION_WINDOWS = 3;
const POD_RETURN_MS = WINDOW_MS;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// a pickup trip (step 6) gives up when it has waited this long at
// the hub without a kit being taken (the order went stale, or kits can no
// longer be taken there): the member flies back to its base and its ledger hold
// goes. Only the time at the hub counts, not the flight there. The same member
// and order start no new trip for the same time after a give-up.
// deps.pickupHubWaitLimitMs overrides it.
const PICKUP_HUB_WAIT_LIMIT_MS = 30 * 60 * 1000;
// A taken kit whose charge has waited at the debt cap this long goes back to
// the corp, and its order closes (money review, 2026-12-07): the order check
// and the charge use one figure now, so only a member whose debt or PI costs
// rose after its take waits, and its kit never stays out of stock for good.
const KEPT_CAP_WAIT_MS = 24 * 60 * 60 * 1000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round(Number(value) * 100) / 100;
}

function createMemberShips(deps = {}) {
  const {
    store,
    ladders,
    training,
    wallets,
    home,
    projectSkills,
    publish,
    DeadlineQueue,
  } = deps;
  for (const [name, value] of Object.entries({ store, ladders, training, wallets, home, projectSkills, publish, DeadlineQueue })) {
    if (!value) throw new TypeError(`createMemberShips requires ${name}`);
  }
  const typeName = typeof deps.typeName === "function" ? deps.typeName : () => null;
  // ship orders: (member) -> the planner's { ready, status,
  // reason } for its order, or null; (member, order) -> takes and fits the kit
  // (async, { success, data: { itemID, typeID, name } }); (member, hull) ->
  // strips a real ship and gives it back to the corp (async). Without takeKit
  // orders are placed and planned but never taken.
  const orderStatus = typeof deps.orderStatus === "function" ? deps.orderStatus : () => null;
  const takeKit = typeof deps.takeKit === "function" ? deps.takeKit : null;
  const rearmStatus = typeof deps.rearmStatus === "function" ? deps.rearmStatus : null;
  const rearmIssuedHull = typeof deps.rearmIssuedHull === "function" ? deps.rearmIssuedHull : null;
  const returnShip = typeof deps.returnShip === "function" ? deps.returnShip : null;
  // Corp economy step 3a, 2026-11-21: members buy their kits
  // (lib/lu/playerCorpPurchases), or () -> it or null (it is built after the
  // member service): buyKit(member, order, taken) charges a taken kit,
  // synchronously; roomOf(member) and estimate(member, rung, fromRung, refit)
  // cap the orders; paid(member, order) keeps an order already charged.
  // Without it ships are free.
  const purchasesOf = typeof deps.purchases === "function" ? deps.purchases : () => deps.purchases || null;
  // Corp economy step 3a: (member, { itemID, typeID }) -> whether
  // the ship a take ended with still stands (lib/ships/kitTaker shipStands):
  // true, false (gone), or null (unreadable now). Without it a recorded ship
  // is taken to stand.
  const shipStands = typeof deps.shipStands === "function" ? deps.shipStands : () => true;
  // (characterID, hullID) -> whether a courier flies the hull
  // now. A ship in use is not given back and stays the active ship.
  const hullBusy = typeof deps.hullBusy === "function" ? deps.hullBusy : () => false;
  // Never throws; `seen` (a Map by hullID) keeps one answer per hull for a pass.
  function isBusy(member, hull, seen = null) {
    if (seen && seen.has(hull.hullID)) return seen.get(hull.hullID);
    let busy = false;
    try {
      busy = Boolean(hullBusy(member.characterID, hull.hullID));
    } catch (_) {
      busy = false;
    }
    if (seen) seen.set(hull.hullID, busy);
    return busy;
  }
  // Operation centers: where a member lives and where its corp keeps its
  // stock, each { stationID, solarSystemID } or null. Both default to the HQ.
  // With a baseOf of its own (step 4: bases by survival) a member goes there;
  // without one everything goes to the HQ.
  const baseOf = typeof deps.baseOf === "function" ? deps.baseOf : (member) => home.resolve(toPositiveInt(member.corporationID, 0));
  // hubOf(corporationID, member): step 11a, the station where the member's
  // order is taken (the office holding its kit); the HQ by default.
  const hubOf = typeof deps.hubOf === "function" ? deps.hubOf : (corporationID) => home.resolve(corporationID);
  // the member ledger (lib/members/memberLedger). A pickup trip
  // holds its member there (kind "kit", ref kit:<characterID>) from the day it
  // starts until the order closes (the flight back to its base is free); a member
  // holding any other work (an op, a courier, a haul, a PI pickup, an install)
  // starts no trip until it is free (step 6). Optional: without it a trip
  // starts whenever the order is ready.
  const ledger = deps.ledger && typeof deps.ledger.claim === "function" ? deps.ledger : null;
  const kitRef = (characterID) => `kit:${characterID}`;
  // (P2-4): the ledger ref of a relocation the queue started.
  const relocateRef = (characterID) => `relocate:${characterID}`;
  const pickupHubWaitLimitMs = Number(deps.pickupHubWaitLimitMs) > 0 ? Number(deps.pickupHubWaitLimitMs) : PICKUP_HUB_WAIT_LIMIT_MS;
  // kitAvailable(member, order) -> true or false from the kit taker
  // (the hull and fittings are in the hub stock), or null when there is no kit
  // taker yet (it is created after the member service): then only the wait
  // limit applies.
  const kitAvailable = typeof deps.kitAvailable === "function" ? deps.kitAvailable : () => null;
  // member+order -> when a trip given up may start again.
  const pickupCooldowns = new Map();
  const cooldownKey = (member) => {
    const order = member.shipOrder || {};
    return `${member.characterID}:${order.kind || ""}:${order.hullTypeID || ""}:${order.hullID || ""}`;
  };
  const inPickupCooldown = (member, nowMs) => {
    const key = cooldownKey(member);
    const until = pickupCooldowns.get(key);
    if (until === undefined) return false;
    if (nowMs >= until) {
      pickupCooldowns.delete(key);
      return false;
    }
    return true;
  };
  const holdsOther = (member) => {
    if (!ledger) return false;
    const held = ledger.holder(toPositiveInt(member.corporationID, 0), toPositiveInt(member.characterID, 0));
    return Boolean(held && held.ref !== kitRef(member.characterID));
  };
  const releaseKit = (member) => {
    if (ledger) ledger.release(toPositiveInt(member.corporationID, 0), toPositiveInt(member.characterID, 0), kitRef(member.characterID));
  };
  // () -> whether kits can be taken at all (raw eve.js's stand-in layer is up).
  // Without it no pickup trip starts: the pilot would wait at the hub forever.
  const canTakeKits = typeof deps.canTakeKits === "function" ? deps.canTakeKits : () => Boolean(takeKit);
  // (P2-3): the work queue, or () -> the queue or null (the queue
  // is built after the member service). While there is one, kits are taken
  // and pickup trips started only through it.
  const queueOf = typeof deps.queue === "function" ? deps.queue : () => deps.queue || null;
  const onQueue = () => {
    try {
      return Boolean(queueOf());
    } catch (_) {
      return false;
    }
  };
  // (P2-4): a station's name for the queue's words, or null.
  const stationNameOf = typeof deps.stationName === "function" ? deps.stationName : () => null;
  const onDocked = typeof deps.onDocked === "function" ? deps.onDocked : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const setTimer = deps.setTimer || ((fn, ms) => {
    const handle = setTimeout(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpMemberShips", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const clearTimer = deps.clearTimer || ((handle) => clearTimeout(handle));
  const log = deps.log || null;
  const arrivals = new DeadlineQueue();
  const reviewsInFlight = new Set();
  let timer = null;
  let timerDueAtMs = Infinity;

  function stateOf(member) {
    return member && member.movement && member.movement.kind ? member.movement.kind : MEMBER_STATE_DOCKED;
  }

  function hangarOf(member) {
    return Array.isArray(member && member.hangar) ? member.hangar : [];
  }

  // hulls of the member's own career, not a branch's second ship.
  function careerHulls(member) {
    return hangarOf(member).filter((hull) => !hull.branchID);
  }

  function branchHulls(member, branchID) {
    return hangarOf(member).filter((hull) => hull.branchID === branchID);
  }

  // the branches whose ships the member flies (Salvager for
  // logistics, Hauler for a Hauler pilot).
  // PI phase 5: given the member's skills, a PI pilot's PI ship branch too.
  function branchIDsOf(member, skills = null) {
    if (typeof ladders.getBranchLadder !== "function") return [];
    if (typeof ladders.branchesFor === "function") return ladders.branchesFor(member, skills) || [];
    return typeof ladders.listBranches === "function" ? ladders.listBranches(member.careerRole) || [] : [];
  }

  // The member's own-ships branch (Hauler for a Hauler pilot), or null.
  function ownShipsBranchOf(member) {
    if (!member || typeof ladders.getBranchLadder !== "function") return null;
    return ownShipsSubOf(member.careerRole, member.subOccupation);
  }

  function variantLadder(member, branchID) {
    return (ladders.getBranchLadder(branchID, member.corporationID) || []).filter((rung) => rung.hullTypeID);
  }

  // Which owned hull stands for which variant of one step: Map rungID -> hull.
  // A hull covers a variant when it was fitted for that rung, or for the same
  // fit at another step (an inherited step). A hull whose fit no rung of the
  // ladder has any more (a deleted or re-saved fit) covers a variant on the
  // same hull type. Each hull covers at most one variant of the step.
  function coverage(hulls, stepRungs, ladder) {
    const knownFits = new Set(ladder.filter((rung) => rung.fit).map((rung) => rung.fit.fittingID));
    const matchers = [
      (hull, rung) => hull.rungID === rung.rungID && hull.typeID === rung.hullTypeID,
      (hull, rung) => variantFittingID(hull.rungID) > 0 && Boolean(rung.fit) &&
        variantFittingID(hull.rungID) === rung.fit.fittingID && hull.typeID === rung.hullTypeID,
      (hull, rung) => !knownFits.has(variantFittingID(hull.rungID)) && hull.typeID === rung.hullTypeID,
    ];
    const out = new Map();
    const used = new Set();
    for (const match of matchers) {
      for (const rung of stepRungs) {
        if (out.has(rung.rungID)) continue;
        const hull = hulls.find((entry) => !used.has(entry.hullID) && match(entry, rung));
        if (hull) {
          out.set(rung.rungID, hull);
          used.add(hull.hullID);
        }
      }
    }
    return out;
  }

  // The step a branch hull stands for: its rung's step, else the step its
  // rung id names; 0 when neither.
  function branchHullStep(member, branchID, hull) {
    const rung = variantLadder(member, branchID).find((entry) => entry.rungID === hull.rungID);
    if (rung) return Number(rung.step) || 0;
    return variantStep(hull.rungID);
  }

  function activeHull(member) {
    const hullID = member && member.activeHullID;
    return hullID ? hangarOf(member).find((hull) => hull.hullID === hullID) || null : null;
  }

  // The rung that defines a hull: the member's own ladder first, then any.
  // ladders are per corp, so the member's corp's ladders.
  function rungForHull(member, typeID) {
    const own = ladders.getLadder(member.careerRole, member.corporationID).find((rung) => rung.hullTypeID === typeID);
    if (own) return own;
    for (const role of ladders.listCareers()) {
      const rung = ladders.getLadder(role, member.corporationID).find((entry) => entry.hullTypeID === typeID);
      if (rung) return rung;
    }
    return null;
  }

  // A hull the member holds needs only its fit's own skills (hull and
  // modules); any other hull the skills its type requires. The plans' skills
  // gate moving up to a step, not flying a ship already held, so a CEO adding
  // a skill to an earlier plan never grounds a pilot.
  function canFly(member, skills, hull) {
    const typeID = hull.typeID;
    const rung = rungOfHull(ladders.getLadder(member.careerRole, member.corporationID), hull) || rungForHull(member, typeID);
    const requirements = rung
      ? flightRequirements(rung)
      : training.itemRequirements(typeID);
    return training.requirementsMet(skills, requirements);
  }

  // the step a hull stands for (ladders from names, phase 4:
  // step rank, not hull rank). A hull remembers the step it was fitted for
  // (rungID); one from before that, or whose step changed hull, stands for
  // the lowest step on its hull type, so a higher step on the same hull is
  // still a step up. -1 off the ladder.
  function hullRank(member, hull) {
    const ladder = ladders.getLadder(member.careerRole, member.corporationID);
    const rung = rungOfHull(ladder, hull);
    return rung ? rung.index : -1;
  }

  // whether the corp lets the member move up to a rung's hull
  // (a closed rung, or the planner's upgrade gate, says no).
  function upgradeVerdict(member, rung) {
    return typeof ladders.canUpgrade === "function" ? ladders.canUpgrade(member, rung) : { allowed: true, reason: null };
  }

  // The best hull in the hangar the member can fly: its highest rung, newest
  // first among equals.
  function bestFlyableHull(member, skills) {
    let best = null;
    // a branch's second ship is never the member's own ship. A
    // Hauler pilot flies its Hauler ships once it has one.
    const own = ownShipsBranchOf(member);
    const ownHulls = own ? branchHulls(member, own) : [];
    const candidates = ownHulls.length > 0 ? ownHulls : careerHulls(member);
    for (const hull of candidates) {
      if (!canFly(member, skills, hull)) continue;
      const rank = ownHulls.length > 0 ? branchHullStep(member, own, hull) : hullRank(member, hull);
      if (!best || rank > best.rank || (rank === best.rank && (hull.acquiredAtMs || 0) > (best.hull.acquiredAtMs || 0))) {
        best = { hull, rank };
      }
    }
    return best ? best.hull : null;
  }

  function hullName(typeID) {
    return typeName(typeID) || String(typeID);
  }

  // ---- arrivals ----

  function armTimer() {
    const head = arrivals.peek();
    const dueAtMs = head ? head.dueAtMs : Infinity;
    if (dueAtMs === timerDueAtMs) return;
    if (timer) clearTimer(timer);
    timer = null;
    timerDueAtMs = dueAtMs;
    if (!Number.isFinite(dueAtMs)) return;
    const delay = Math.max(0, Math.min(MAX_TIMER_DELAY_MS, dueAtMs - now()));
    timer = setTimer(() => {
      timer = null;
      timerDueAtMs = Infinity;
      processDue(now());
    }, delay);
  }


  const dismissalInFlight = new Set();
  function progressDismissal(characterID) {
    if (dismissalInFlight.has(characterID)) return;
    dismissalInFlight.add(characterID);
    void Promise.resolve().then(async () => {
      await store.waitForDismissalSave();
      let member = store.getMember(characterID), job = member?.pendingDismissalReturns;
      if (member?.state !== "departed" || job?.schema !== 1) return;
      const persisted = store.readDismissalMember(characterID);
      if (persisted?.success !== true || JSON.stringify(persisted.data.pendingDismissalReturns) !== JSON.stringify(job)) return;
      if (job.phase === "complete") {
        save({ ...member, pendingDismissalReturns: null,
          lastDismissalReturn: { key: job.key, returnedAtMs: job.returnedAtMs, itemIDs: job.entries.map(entry => entry.original.itemID) } });
        return;
      }
      if (!job.destinationLocationID) {
        const officeID = deps.dismissalOffice?.(member);
        if (Number.isSafeInteger(officeID) && officeID > 0) save({ ...member,
          pendingDismissalReturns: { ...job, destinationLocationID: officeID } });
        return;
      }
      const entry = job.entries.find(entry => job.done[entry.original.itemID] !== true);
      if (!entry) {
        save({ ...member, pendingDismissalReturns: { ...job, phase: "complete", returnedAtMs: now() } });
        return;
      }
      const result = await deps.returnDismissalItem(member, job, entry);
      member = store.getMember(characterID);
      if (member?.state !== "departed" || JSON.stringify(member.pendingDismissalReturns) !== JSON.stringify(job)) return;
      if (result?.success !== true || result.durable !== true) {
        const error = result?.errorMsg || "PLAYER_CORP_RETURN_ACK_PENDING";
        if (job.lastError !== error) save({ ...member, pendingDismissalReturns: { ...job, lastError: error } });
        return;
      }
      const done = { ...job.done, [entry.original.itemID]: true };
      const finishedHulls = new Set(job.hulls.filter(hull => job.entries.filter(item => item.hullID === hull.hullID)
        .every(item => done[item.original.itemID] === true)).map(hull => hull.hullID));
      const saved = save({ ...member, hangar: (member.hangar || []).filter(hull => !finishedHulls.has(hull.hullID)),
        activeHullID: finishedHulls.has(member.activeHullID) ? null : member.activeHullID,
        pendingDismissalReturns: { ...job, done, lastError: null } });
      if (!saved?.success) return;
      await store.waitForDismissalSave();
    }).catch(error => { if (log) log.warn("[PlayerCorpMembers] dismissal return pending: " + error.message); })
      .finally(() => { dismissalInFlight.delete(characterID); const member = store.getMember(characterID); if (member) schedule(member); });
  }

  function schedule(member) {
    const key = String(member.characterID);
    if (member.state === "departed" && member.pendingDismissalReturns) {
      arrivals.schedule(key, now() + 1000, null);
    } else if (member.state === "active" && member.movement && Number.isFinite(Number(member.movement.arrivesAtMs))) {
      arrivals.schedule(key, Number(member.movement.arrivesAtMs), null);
    } else {
      arrivals.remove(key);
    }
    armTimer();
  }

  function save(member) {
    const saved = store.saveMember(member);
    if (!saved || saved.success !== true) {
      return saved || { success: false, errorMsg: "PLAYER_CORP_MEMBER_WRITE_FAILED" };
    }
    schedule(member);
    return { success: true };
  }

  // Moves one real hull to a station: a corp hull with the corp's move, a ship
  // the member owns with the member's. Never throws; a failure is logged and
  // the hull stays where it is.
  function moveHull(member, hull, stationID) {
    let moved = null;
    try {
      moved = hull.source === HULL_SOURCE_CORP
        ? home.moveIssuedHull(member.corporationID, hull.itemID, stationID)
        : typeof home.moveOwnedShip === "function"
          ? home.moveOwnedShip(member.characterID, hull.itemID, stationID, { corporationID: member.corporationID })
          : { success: false, errorMsg: "PLAYER_CORP_HULL_MOVE_UNAVAILABLE" };
    } catch (error) {
      moved = { success: false, errorMsg: error.message };
    }
    if (moved && moved.success) {
      if (log && typeof log.info === "function") {
        log.info(`[PlayerCorpMembers] hull ${hull.itemID} of member ${member.characterID} moved to station ${stationID}`);
      }
    } else if (log) {
      log.warn(`[PlayerCorpMembers] hull ${hull.itemID} did not follow member ${member.characterID}: ${moved && moved.errorMsg}`);
    }
    return Boolean(moved && moved.success);
  }

  function hullStation(hull) {
    return typeof home.locationOf === "function" ? toPositiveInt(home.locationOf(hull.itemID), 0) : 0;
  }

  // Moves the member's real hulls (corp-issued and its own ship-order ships)
  // to the station it now lives at. With fromStationID only the hulls standing
  // at the station the member left go; a hull a courier or haul flies stays,
  // and the next review gathers it once it is free. A pod trip carries nothing.
  // With onlyHullID (a refit pickup trip) just that ship flies.
  function carryIssuedHulls(member, stationID, { fromStationID = 0, pod = false, onlyHullID = null } = {}) {
    if (pod) return;
    const from = toPositiveInt(fromStationID, 0);
    const seen = new Map();
    for (const hull of hangarOf(member)) {
      if (!isRealShip(hull) || isBusy(member, hull, seen)) continue;
      if (onlyHullID && hull.hullID !== onlyHullID) continue;
      if (from && hullStation(hull) !== from) continue;
      moveHull(member, hull, stationID);
    }
  }

  // A docked member's ships that were left behind (a courier had one, or a
  // move failed) are brought to its base. Never throws.
  function gatherShips(member) {
    const base = toPositiveInt(member.homeStationID, 0);
    if (!base || stateOf(member) !== MEMBER_STATE_DOCKED) return;
    // A member fetching its ship at the hub leaves the ships at its base alone;
    // only a refit's ship that did not make the trip (busy, or its move
    // failed) is brought, or the refit could never be taken.
    const refitHullID = member.pickup
      ? (member.shipOrder && member.shipOrder.kind === "refit" && member.shipOrder.hullID) || null
      : null;
    if (member.pickup && !refitHullID) return;
    const seen = new Map();
    for (const hull of hangarOf(member)) {
      if (refitHullID && hull.hullID !== refitHullID) continue;
      if (!isRealShip(hull) || isBusy(member, hull, seen)) continue;
      const at = hullStation(hull);
      if (!at || at === base) continue;
      moveHull(member, hull, base);
    }
  }

  // Step 6: the trip a member with a ready ship order makes to the hub when
  // it lives elsewhere. { target (the hub), hubName, pod (a new ship: the pod
  // flies, no hulls carried), hullID (a refit: only that ship flies) } or
  // null. It starts only when the member is docked, free (no op, no delivery)
  // and its order is ready; once it heads for the hub or sits there it stays
  // until the order closes (then baseOf is its base again and it flies back).
  // Never throws.
  function pickupOf(member) {
    try {
      const order = member && member.shipOrder;
      if (!order) return null;
      const hub = hubOf(toPositiveInt(member.corporationID, 0), member);
      const base = baseOf(member);
      if (!hub || !base || base.stationID === hub.stationID) return null;
      const kind = stateOf(member);
      const heading = kind === MEMBER_STATE_DOCKED ? toPositiveInt(member.homeStationID, 0) : toPositiveInt(member.movement && member.movement.toStationID, 0);
      if (heading !== hub.stationID) {
        if (kind !== MEMBER_STATE_DOCKED || holdsOther(member) || !canTakeKits()) return null;
        if (inPickupCooldown(member, now())) return null; // it just gave this order up
        const status = orderStatus(member);
        if (!status || !status.ready) return null;
        // The planner's verdict is from its last refresh: one for an order
        // since replaced says nothing about this one.
        if (status.hullTypeID && toPositiveInt(status.hullTypeID, 0) !== toPositiveInt(order.hullTypeID, 0)) return null;
      }
      const refit = order.kind === "refit";
      return {
        target: { stationID: hub.stationID, solarSystemID: hub.solarSystemID },
        hubName: hub.stationName || null,
        base: { stationID: base.stationID, solarSystemID: base.solarSystemID },
        pod: !refit,
        hullID: refit ? order.hullID || null : null,
      };
    } catch (_) {
      return null;
    }
  }

  function startRelocation(member, target, nowMs, trip = null) {
    const from = member.movement && member.movement.kind === MEMBER_STATE_RELOCATING
      ? { stationID: member.movement.fromStationID, solarSystemID: member.movement.fromSystemID }
      : { stationID: member.homeStationID, solarSystemID: member.homeSystemID };
    const windows = 1 + (toPositiveInt(member.actorNumber, 0) % RELOCATION_WINDOWS);
    // (P2-4): a relocation the queue started stays the queue's
    // when it is retargeted (the base moved again mid-flight).
    const queued = !trip && queuedRelocation(member);
    return {
      ...member,
      movement: {
        kind: MEMBER_STATE_RELOCATING,
        fromStationID: toPositiveInt(from.stationID, 0) || null,
        fromSystemID: toPositiveInt(from.solarSystemID, 0) || null,
        toStationID: target.stationID,
        toSystemID: target.solarSystemID,
        startedAtMs: nowMs,
        arrivesAtMs: nowMs + windows * WINDOW_MS,
        ...(trip && trip.pod ? { pod: true } : {}),
        ...(trip && trip.hullID ? { onlyHullID: trip.hullID } : {}),
        ...(queued ? { relocate: true } : {}),
      },
      updatedAtMs: nowMs,
    };
  }

  // (P2-4): whether the member flies a relocation the work queue
  // started (held in the ledger as relocate:<characterID> until it lands).
  function queuedRelocation(member) {
    const movement = member && member.movement;
    return Boolean(movement && movement.kind === MEMBER_STATE_RELOCATING && movement.relocate === true);
  }

  // (P2-4): the queue's relocation of this member is over (landed,
  // turned back, or its pod flies instead): its hold goes.
  function releaseRelocation(member) {
    if (ledger) ledger.release(toPositiveInt(member.corporationID, 0), toPositiveInt(member.characterID, 0), relocateRef(member.characterID));
  }

  // Brings a member's base in line with where it should live (baseOf: its
  // operation center, or the corp HQ): a member with no base yet (a row from
  // before homes existed) is simply based there; one based elsewhere starts
  // relocating, and one already travelling is retargeted. Returns the member
  // unchanged when nothing differs.
  // options.startTrip (P2-3): the work queue starts the pickup trip; with a
  // queue no other caller does (a trip already on the row carries on).
  function followHome(member, corporation, nowMs, options = {}) {
    const next = followHomeRow(member, corporation, nowMs, options);
    // (P2-4): a queue relocation turned back where it came from.
    if (next !== member && queuedRelocation(member) && !queuedRelocation(next)) releaseRelocation(member);
    return next;
  }

  function followHomeRow(member, corporation, nowMs, options = {}) {
    // a member on a work trip goes where the trip goes.
    const trip = workTripOf(member);
    if (trip) return moveToward(member, trip.leg === "home" ? trip.base : { stationID: trip.stationID, solarSystemID: trip.solarSystemID }, nowMs, null);
    let pick = pickupOf(member);
    if (pick && !member.pickup && onQueue() && !(options && options.startTrip)) pick = null;
    // a trip that starts now takes the member in the ledger first;
    // a member that got other work since the check stays home.
    if (pick && ledger && !member.pickup && stateOf(member) === MEMBER_STATE_DOCKED) {
      const held = ledger.claim(toPositiveInt(member.corporationID, 0), toPositiveInt(member.characterID, 0),
        { kind: "kit", ref: kitRef(member.characterID), label: "Ship pickup trip" });
      if (!held.success) pick = null;
    }
    const target = pick ? pick.target : (baseOf(member) || home.resolve(corporation));
    if (!target) return member;
    // (P2-4): with a work queue a docked member at a base that
    // moved waits for its relocate order; only a pickup trip's way home (or a
    // member with no base yet, simply based there) is set off here.
    if (!pick && !member.pickup && onQueue() && stateOf(member) === MEMBER_STATE_DOCKED && toPositiveInt(member.homeStationID, 0)) {
      return member;
    }
    let next = moveToward(member, target, nowMs, pick);
    // The base the member fetches its ship from, kept on the row so placement
    // still counts it there while it is at the hub.
    const had = member.pickup || null;
    if (pick && (!had || had.stationID !== pick.base.stationID)) {
      // atHubSinceMs is stamped when the member docks at the hub.
      next = { ...next, pickup: { ...pick.base }, updatedAtMs: nowMs };
    } else if (!pick && had) {
      const { pickup, ...rest } = next;
      next = { ...rest, updatedAtMs: nowMs };
      releaseKit(member); // the trip is over
    }
    return next;
  }

  // the row's work trip marker, or null.
  function workTripOf(member) {
    const trip = member && member.workTrip;
    return trip && trip.ref && toPositiveInt(trip.stationID, 0) && trip.base && toPositiveInt(trip.base.stationID, 0) ? trip : null;
  }

  // a work trip's way out or home, or a plain move (P2-4), for a
  // docked member. target { stationID, solarSystemID } (left out on the way
  // home: the trip's base). options: durationMs (the flight; else one to three
  // windows, as a relocation), trip: { ref } (the way out: the marker goes on
  // the row, its base where the member is now) or { ref, home: true } (the
  // way back), relocate: true (a plain move the work queue started, P2-4:
  // movement.relocate marks it until it lands). Asked again for the same leg
  // it changes nothing. -> { success,
  // data: { member, arrivesAtMs } } or a refusal.
  function startMove(characterID, target = null, options = {}) {
    const member = store.getMember(toPositiveInt(characterID, 0));
    if (!member || member.state !== "active") return refusal("PLAYER_CORP_MEMBER_NOT_FOUND");
    const nowMs = now();
    const tripSpec = options && options.trip && options.trip.ref ? options.trip : null;
    const ref = tripSpec ? String(tripSpec.ref) : null;
    const home = Boolean(tripSpec && tripSpec.home);
    const current = workTripOf(member);
    if (current && current.ref !== ref) return refusal("PLAYER_CORP_MEMBER_ON_TRIP", { ref: current.ref });
    let goal = target;
    if (home) {
      if (!current) return refusal("PLAYER_CORP_WORK_TRIP_NOT_FOUND");
      goal = current.base;
    }
    const stationID = toPositiveInt(goal && goal.stationID, 0);
    if (!stationID) return refusal("PLAYER_CORP_STATION_REQUIRED");
    const solarSystemID = toPositiveInt(goal.solarSystemID, 0) || null;
    const leg = home ? "home" : "out";
    const here = toPositiveInt(member.homeStationID, 0);
    const docked = stateOf(member) === MEMBER_STATE_DOCKED;
    // Docked at the base on the way home (or never left it): the trip's
    // marker goes, whatever leg it shows.
    if (home && docked && here === stationID) {
      const { workTrip: _trip, ...rest } = member;
      const next = { ...rest, updatedAtMs: nowMs };
      const saved = save(next);
      if (!saved.success) return saved;
      publish(next);
      return { success: true, data: { member: next, arrivesAtMs: nowMs } };
    }
    // The same leg again: already under way, or already there.
    if (current && current.leg === leg && (docked
      ? here === stationID
      : toPositiveInt(member.movement && member.movement.toStationID, 0) === stationID)) {
      return { success: true, data: { member, arrivesAtMs: Number(member.movement && member.movement.arrivesAtMs) || nowMs } };
    }
    if (!docked) return refusal("PLAYER_CORP_MEMBER_TRAVELLING");
    const durationMs = Number(options && options.durationMs) > 0 ? Number(options.durationMs) : null;
    let next = member;
    if (here !== stationID) {
      next = startRelocation(member, { stationID, solarSystemID }, nowMs);
      if (durationMs) next = { ...next, movement: { ...next.movement, arrivesAtMs: nowMs + durationMs } };
      if (ref) next = { ...next, movement: { ...next.movement, trip: ref } };
      else if (options && options.relocate === true) next = { ...next, movement: { ...next.movement, relocate: true } };
    }
    if (ref) {
      // The base is where the trip began: set off again from elsewhere (a
      // pod landed at another station), it is still the one it goes home to.
      const base = current ? current.base : { stationID: here, solarSystemID: toPositiveInt(member.homeSystemID, 0) || null };
      next = { ...next, workTrip: { ref, stationID: home ? toPositiveInt(current.stationID, 0) : stationID, solarSystemID: home ? current.solarSystemID || null : solarSystemID, base, leg } };
    }
    next = { ...next, updatedAtMs: nowMs };
    const saved = save(next);
    if (!saved.success) return saved;
    publish(next);
    return { success: true, data: { member: next, arrivesAtMs: Number(next.movement && next.movement.arrivesAtMs) || nowMs } };
  }

  // whether a member on a pickup trip sits docked at the hub.
  function atPickupHub(member) {
    try {
      if (stateOf(member) !== MEMBER_STATE_DOCKED) return false;
      const hub = hubOf(toPositiveInt(member.corporationID, 0), member);
      return Boolean(hub) && toPositiveInt(member.homeStationID, 0) === toPositiveInt(hub.stationID, 0);
    } catch (_) {
      return false;
    }
  }

  // why the kit taker says the order's kit cannot be taken now
  // (what is short in the hub stock, or that the order is no longer ready), or
  // null when it can, or when there is no kit taker yet (null from it).
  function kitMissing(member) {
    try {
      const order = member.shipOrder;
      if (!order) return null;
      const available = kitAvailable(member, order);
      if (available === null || available === undefined) return null;
      if (available !== true) return typeof available === "string" ? available : "not in the hub stock";
      const status = orderStatus(member);
      if (!status || !status.ready) return "the order is no longer ready";
      if (status.hullTypeID && toPositiveInt(status.hullTypeID, 0) !== toPositiveInt(order.hullTypeID, 0)) return "the order is no longer ready (it was replaced)";
      return null;
    } catch (_) {
      return null;
    }
  }

  // stamps pickup.atHubSinceMs on a member that is docked at the
  // hub on a trip and has none. Returns the member (stamped, not saved).
  function stampAtHub(member, nowMs) {
    const trip = member && member.pickup;
    if (!trip || trip.atHubSinceMs || !atPickupHub(member)) return member;
    return { ...member, pickup: { ...trip, atHubSinceMs: nowMs } };
  }

  // a pickup trip gives up when it has waited PICKUP_HUB_WAIT_LIMIT_MS
  // at the hub, or at once when the kit taker says the kit cannot be taken now.
  // The flight to the hub is not counted. The trip is cleared as an order close
  // clears it, the member heads back to its base, and the kit hold goes once the
  // row is saved. A trip with no hub stamp that is at the hub gets one now.
  // Returns the member as stored.
  function expirePickup(member, nowMs) {
    if (!member || !member.pickup || !atPickupHub(member)) return member;
    let current = member;
    if (!current.pickup.atHubSinceMs) {
      const stamped = stampAtHub(current, nowMs);
      if (!save(stamped).success) return member;
      current = stamped;
    }
    const waitedMs = nowMs - Number(current.pickup.atHubSinceMs);
    let why = null;
    if (waitedMs >= pickupHubWaitLimitMs) why = `no kit taken after waiting ${Math.round(waitedMs / 60000)} min at the hub (limit ${Math.round(pickupHubWaitLimitMs / 60000)} min)`;
    else {
      const missing = kitMissing(current);
      if (missing) why = `its kit cannot be taken at the hub: ${missing}`;
    }
    if (!why) return current;
    const { pickup: _pickup, ...rest } = current;
    const target = baseOf(current) || home.resolve(toPositiveInt(current.corporationID, 0));
    const next = { ...(target ? moveToward(rest, target, nowMs, null) : rest), updatedAtMs: nowMs };
    const saved = save(next);
    if (!saved.success) {
      if (log) log.warn(`[PlayerCorpMembers] pickup trip of ${current.characterID} not ended: ${saved.errorMsg}`);
      return current;
    }
    pickupCooldowns.set(cooldownKey(current), nowMs + pickupHubWaitLimitMs);
    releaseKit(current);
    const order = current.shipOrder || {};
    if (log) {
      log.warn(`[PlayerCorpMembers] pickup trip of ${current.characterID} for its ${order.kind || "ship"} order (${order.hullName || order.hullTypeID || "unknown hull"}) gave up: ${why}; back to its base`);
    }
    publish(next);
    return next;
  }

  function moveToward(member, target, nowMs, pick) {
    if (!toPositiveInt(member.homeStationID, 0)) {
      return { ...member, homeStationID: target.stationID, homeSystemID: target.solarSystemID, updatedAtMs: nowMs };
    }
    const kind = stateOf(member);
    if (kind === MEMBER_STATE_DOCKED) {
      return member.homeStationID === target.stationID ? member : startRelocation(member, target, nowMs, pick);
    }
    if (member.movement.toStationID === target.stationID) return member;
    if (kind === MEMBER_STATE_PODDED) {
      return {
        ...member,
        movement: { ...member.movement, toStationID: target.stationID, toSystemID: target.solarSystemID },
        updatedAtMs: nowMs,
      };
    }
    // It never left: the station it is relocating from is where it should be.
    if (toPositiveInt(member.movement.fromStationID, 0) === target.stationID && member.homeStationID === target.stationID) {
      return { ...member, movement: null, updatedAtMs: nowMs };
    }
    return startRelocation(member, target, nowMs, pick);
  }

  function arrive(member, nowMs) {
    const movement = member.movement;
    const stationID = toPositiveInt(movement.toStationID, 0);
    let next = {
      ...member,
      homeStationID: stationID,
      homeSystemID: toPositiveInt(movement.toSystemID, 0),
      movement: null,
      updatedAtMs: nowMs,
    };
    carryIssuedHulls(next, stationID, {
      fromStationID: movement.fromStationID,
      pod: movement.pod === true || movement.kind === MEMBER_STATE_PODDED,
      onlyHullID: movement.onlyHullID || null,
    });
    if (movement.kind === MEMBER_STATE_PODDED && !next.activeHullID) {
      // Corp economy step 3b review, 2026-11-21: the pod lands
      // in a ship the member still owns; one it gave back leaves the row.
      next = withoutGoneShips(next);
      const best = bestFlyableHull(next, projectSkills(next, nowMs));
      next = { ...next, activeHullID: best ? best.hullID : null };
    }
    return next;
  }

  // Lands every member whose arrival is due. A member whose HQ moved again
  // while it travelled sets off for the new one.
  function processDue(nowMs = now()) {
    const landed = [];
    let returnJobs = 0;
    for (let entry = arrivals.popDue(nowMs); entry; entry = arrivals.popDue(nowMs)) {
      const member = store.getMember(toPositiveInt(entry.key, 0));
      if (member?.state === "departed" && member.pendingDismissalReturns) {
        if (returnJobs++ >= 20) { arrivals.schedule(entry.key, entry.dueAtMs, null); break; }
        progressDismissal(member.characterID); continue;
      }
      if (!member || member.state !== "active" || !member.movement) continue;
      if (Number(member.movement.arrivesAtMs) > nowMs) {
        schedule(member);
        continue;
      }
      let next = arrive(member, nowMs);
      // back at the base a work trip left: the trip is over.
      const trip = workTripOf(next);
      if (trip && trip.leg === "home" && toPositiveInt(next.homeStationID, 0) === toPositiveInt(trip.base.stationID, 0)) {
        const { workTrip: _trip, ...rest } = next;
        next = rest;
      }
      next = followHome(next, toPositiveInt(next.corporationID, 0), nowMs);
      next = stampAtHub(next, nowMs); // the hub wait starts here
      const saved = save(next);
      if (!saved.success) {
        if (log) log.warn(`[PlayerCorpMembers] arrival not saved for ${member.characterID}: ${saved.errorMsg}`);
        continue;
      }
      publish(next);
      landed.push(next.characterID);
      // (P2-4): a relocation the queue started has landed.
      if (queuedRelocation(member) && !queuedRelocation(next)) releaseRelocation(member);
      next = expirePickup(next, nowMs); // no kit to take at the hub: give up at once
      if (stateOf(next) === MEMBER_STATE_DOCKED && onDocked) onDocked(next.characterID);
    }
    armTimer();
    return landed;
  }

  function track(member) {
    schedule(member);
  }

  // A row built before an await is saved with where the member lives and
  // travels as the store has it now: a relocation (relocateCorp), a pod trip
  // or an arrival written meanwhile is kept, never undone.
  function withStoredWhereabouts(member) {
    const stored = store.getMember(toPositiveInt(member.characterID, 0));
    if (!stored) return member;
    if (stored.homeStationID === member.homeStationID && stored.homeSystemID === member.homeSystemID &&
        stored.movement === member.movement && stored.pickup === member.pickup && stored.workTrip === member.workTrip) return member;
    // The pickup trip's base (step 6) and a work trip's marker travel with the trip.
    const { pickup: _pickup, workTrip: _workTrip, ...rest } = member;
    return {
      ...rest,
      homeStationID: stored.homeStationID,
      homeSystemID: stored.homeSystemID,
      movement: stored.movement || null,
      ...(stored.pickup ? { pickup: stored.pickup } : {}),
      ...(stored.workTrip ? { workTrip: stored.workTrip } : {}),
    };
  }

  function stop() {
    if (timer) clearTimer(timer);
    timer = null;
    timerDueAtMs = Infinity;
    arrivals.clear();
  }

  // ---- hangar ----

  function addHull(member, hull, nowMs, makeActive) {
    const serial = toPositiveInt(hull.serial, 0) || Math.max(1, toPositiveInt(member.nextHullSerial, 1));
    const entry = {
      hullID: `${member.characterID}-${serial}`,
      typeID: toPositiveInt(hull.typeID, 0),
      name: String(hull.name || hullName(hull.typeID)),
      source: hull.source,
      acquiredAtMs: nowMs,
      ...(hull.itemID ? { itemID: toPositiveInt(hull.itemID, 0) } : {}),
      ...(hull.division ? { division: toPositiveInt(hull.division, 0) } : {}),
      ...(hull.pricePaid ? { pricePaid: roundIsk(hull.pricePaid) } : {}),
      // Corp economy step 3a: the member bought it from the corp.
      ...(hull.purchase ? { purchase: hull.purchase } : {}),
      // a branch's second ship and the rung it was fitted for.
      ...(hull.branchID ? { branchID: String(hull.branchID), rungID: String(hull.rungID || "") }
        : hull.rungID ? { rungID: String(hull.rungID) } : {}),
    };
    // The highest step the member has held, so a lost ship is replaced there.
    // Kept per career: another career's ladder has other steps.
    const heldRung = hull.branchID ? null : rungOfHull(ladders.getLadder(member.careerRole, member.corporationID), entry);
    const maxHeldRungIndex = Math.max(heldIndexOf(member), heldRung ? heldRung.index : -1);
    return {
      member: {
        ...member,
        ...(maxHeldRungIndex >= 0 ? { maxHeldRungIndex, maxHeldRungCareer: member.careerRole || null } : {}),
        hangar: [...hangarOf(member), entry],
        nextHullSerial: Math.max(toPositiveInt(member.nextHullSerial, 1), serial + 1),
        activeHullID: makeActive ? entry.hullID : member.activeHullID || null,
        updatedAtMs: nowMs,
      },
      hull: entry,
    };
  }

  function removeHull(member, hullID, nowMs) {
    const hangar = hangarOf(member).filter((hull) => hull.hullID !== hullID);
    let activeHullID = member.activeHullID === hullID ? null : member.activeHullID || null;
    const next = { ...member, hangar, activeHullID, updatedAtMs: nowMs };
    if (!activeHullID && stateOf(next) === MEMBER_STATE_DOCKED) {
      const best = bestFlyableHull(next, projectSkills(next, nowMs));
      activeHullID = best ? best.hullID : null;
    }
    return { ...next, activeHullID };
  }

  // A new member's hulls: one a veteran brings, or the starter program's.
  // The best one it can fly becomes its ship. Returns the member, unsaved.
  function withStartingHulls(member, hulls, nowMs = now()) {
    let next = member;
    for (const hull of Array.isArray(hulls) ? hulls : []) {
      if (!toPositiveInt(hull && hull.typeID, 0)) continue;
      next = addHull(next, hull, nowMs, false).member;
    }
    if (next === member || next.activeHullID || stateOf(next) !== MEMBER_STATE_DOCKED) return next;
    const best = bestFlyableHull(next, projectSkills(next, nowMs));
    return { ...next, activeHullID: best ? best.hullID : null };
  }

  function dockedAtHome(member, target) {
    return stateOf(member) === MEMBER_STATE_DOCKED &&
      Boolean(target) && toPositiveInt(member.homeStationID, 0) === target.stationID;
  }

  function refusal(errorMsg, data) {
    return { success: false, errorMsg, ...(data ? { data } : {}) };
  }

  // ---- ship orders ----
 
  // (step 2, "Member ships from corp industry"; decided
  // 2026-11-09): members never buy ships. A member that needs one places a
  // ship order with its corp, kept on its row as `shipOrder`; the planner
  // turns it into build work for the corp's industrialists (planned before
  // Corporation Projects) and says when the kit (the hull and its [Auto Corp]
  // fit's modules) is in the corp hangar for it. The member then takes the kit
  // and fits it itself (deps.takeKit, through raw eve.js). Since corp economy
  // step 3a (2026-11-21) the member buys the kit it takes at cost, on loan
  // what its wallet cannot pay (deps.purchases); over the debt cap only a
  // member with no ship gets one, the cheapest rung that does its job.
  //
  //   replacement  docked with no hull it can fly (lost its ship)
  //   starter      docked with no hull, never had one
  //   upgrade      a higher rung of its ladder it can fly, the corp allows
  //                (upgrade gate) and that has a usable fit
 
  // One open order per member. It is dropped when the member no longer needs
  // it, and replaced when the rung it wants changes.

  function hullRungs(member) {
    return ladders.getLadder(member.careerRole, member.corporationID).filter((rung) => rung.hullTypeID);
  }

  function usableFit(rung) {
    return Boolean(rung && rung.fit) && !rung.closed;
  }

  // (fit must online, phase 5): whether the member's skills
  // online the step's whole fit; { ok: true } without a check.
  // explain: also the plain detail and fix (costly; only for the text shown).
  function onlineVerdict(member, rung, skills, explain = false) {
    if (typeof ladders.fitOnlines !== "function") return { ok: true };
    return ladders.fitOnlines(member, rung, skills, { explain }) || { ok: true };
  }

  // whether a rung (a variant or a branch step) can be ordered
  // now: trained, usable fit, onlines with its skills, and the corp's gate allows it.
  function rungOpen(member, rung, skills) {
    return training.requirementsMet(skills, rung.requirements) && usableFit(rung) &&
      onlineVerdict(member, rung, skills).ok && upgradeVerdict(member, rung).allowed;
  }

  // Why a variant is not ordered, as wantedOrder's { kind: null, reason, next },
  // or null when nothing blocks it.
  function variantBlocked(member, rung, skills, explain = false) {
    if (!training.requirementsMet(skills, rung.requirements)) return { kind: null, reason: "NOT_TRAINED", next: describeRung(rung) };
    if (!rung.fit) return { kind: null, reason: "NO_FIT", next: describeRung(rung) };
    if (rung.closed) return { kind: null, reason: "FIT_REFUSED", next: describeRung(rung) };
    const online = onlineVerdict(member, rung, skills, explain);
    if (!online.ok) {
      return { kind: null, reason: "FIT_WONT_ONLINE", next: { ...describeRung(rung), detail: online.detail || null, fix: online.fix || null } };
    }
    const verdict = upgradeVerdict(member, rung);
    if (!verdict.allowed) return { kind: null, reason: verdict.reason || "UPGRADE_BLOCKED", next: { ...describeRung(rung), blocked: verdict } };
    return null;
  }

  // The order the member needs now: { kind, rung } or { kind: null, reason, next? }.
  function wantedOrder(member, nowMs = now()) {
    return capped(member, uncappedOrder(member, nowMs), nowMs);
  }

  // the rungs a member with no ship it can fly may get: those it
  // flies (or flew: a held step counts on the fit's skills alone).
  function metRungs(member, rungs, skills) {
    const heldIndex = heldIndexOf(member);
    return rungs.filter((rung) => training.requirementsMet(skills, rung.requirements) ||
      (rung.index <= heldIndex && rung.fit && training.requirementsMet(skills, flightRequirements(rung))));
  }

  // Corp economy step 3a, E11: a member's debt cap. The room is
  // DEBT_CAP - owed + its wallet's balance less its PI reserve, the figure the
  // charge spends (playerCorpPurchases spendableOf), not what it may spend now:
  // a member ledger hold (a trip) makes that 0, and the cap would drop and
  // re-place its orders. The price is asked first, so the wallet and its PI
  // reserve are read only when the loan room alone is short.
  // Over it a member with no ship it can fly gets the cheapest rung that does
  // its job (the loan over the cap is written off when it buys); every other
  // order waits (DEBT_CAP). An order already charged is never capped: it is
  // the member's (paidOrder, runReview).
  function capped(member, wanted, nowMs) {
    const buying = purchasesOf();
    if (!buying || typeof buying.roomOf !== "function" || !wanted || !wanted.kind || wanted.kind === "restep") return wanted;
    if (paidOrder(member)) return wanted;
    let room;
    let price;
    try {
      price = estimateOf(buying, member, wanted.rung, wanted.fromRung, wanted.kind === "refit");
      room = Number(buying.roomOf(member, price));
    } catch (error) {
      if (log) log.warn(`[PlayerCorpMembers] debt room of ${member.characterID} unreadable: ${error.message}`);
      return wanted;
    }
    if (!Number.isFinite(room) || price <= room) return wanted;
    if (wanted.kind === "starter" || wanted.kind === "replacement") {
      const rung = cheapestRung(buying, member, groundedRungs(member, projectSkills(member, nowMs)));
      return rung ? { ...wanted, rung } : wanted;
    }
    return { kind: null, reason: "DEBT_CAP", next: describeRung(wanted.rung) };
  }

  function estimateOf(buying, member, rung, fromRung = null, refit = false) {
    if (typeof buying.estimate !== "function" || !rung) return 0;
    return Math.max(0, Number(buying.estimate(member, rung, fromRung, refit)) || 0);
  }

  // Corp economy step 3a: the member's ship order when its kit is
  // already charged (a crash or a failed save after the charge, before the
  // hangar row): it stands as it is, never dropped or re-priced, and the next
  // review finishes it (finishTaken). null otherwise.
  function paidOrder(member, order = member && member.shipOrder) {
    const buying = order ? purchasesOf() : null;
    if (!buying || typeof buying.paid !== "function") return null;
    try {
      return buying.paid(member, order) ? order : null;
    } catch (error) {
      if (log) log.warn(`[PlayerCorpMembers] purchase of ${member.characterID} unreadable: ${error.message}`);
      return null;
    }
  }

  // An order as placed, without what its take pinned on it (owned, ship).
  function bareOrder(entry) {
    const rest = { ...(entry || {}) };
    delete rest.owned;
    delete rest.ship;
    delete rest.capWaitSinceMs;
    return rest;
  }

  // Corp economy step 3a, 2026-11-21: the ship an order's take
  // ended with, recorded on the order before the charge (recordShip): {
  // itemID, stationID, typeID, contents, owned?, before? }; for a paid order
  // the bought line's { itemID, stationID, typeID } when the order lost it.
  // null when none.
  function takenShipOf(member, order = member && member.shipOrder) {
    if (!order) return null;
    if (order.ship && toPositiveInt(order.ship.itemID, 0)) return order.ship;
    const buying = purchasesOf();
    if (!buying || typeof buying.boughtOf !== "function") return null;
    try {
      const line = buying.boughtOf(member, order);
      return line && line.ship && toPositiveInt(line.ship.itemID, 0) ? line.ship : null;
    } catch (_) {
      return null;
    }
  }

  // The member's order when its take already ended (its ship recorded, or its
  // kit paid): it is finished, never taken again. null otherwise.
  function finishingOrder(member) {
    const order = member && member.shipOrder;
    return order && (takenShipOf(member, order) || paidOrder(member, order)) ? order : null;
  }

  // The rungs a grounded member could be given now: its own ladder's (or a
  // Hauler's own ships ladder) that it flies, with a usable fit that onlines
  // and that the corp allows.
  function groundedRungs(member, skills) {
    const ownBranch = ownShipsBranchOf(member);
    if (ownBranch) return variantLadder(member, ownBranch).filter((rung) => rungOpen(member, rung, skills));
    return metRungs(member, hullRungs(member), skills).filter((rung) => usableFit(rung) &&
      upgradeVerdict(member, rung).allowed && onlineVerdict(member, rung, skills).ok);
  }

  // The lowest estimate, then the lowest step.
  function cheapestRung(buying, member, rungs) {
    let best = null;
    for (const rung of rungs) {
      const price = estimateOf(buying, member, rung);
      if (!best || price < best.price || (price === best.price && Number(rung.index) < Number(best.rung.index))) best = { rung, price };
    }
    return best ? best.rung : null;
  }

  function uncappedOrder(member, nowMs) {
    const ownBranch = ownShipsBranchOf(member);
    if (ownBranch) {
      // a Hauler pilot flies only its Hauler ships, never its main occupation's.
      const skills = projectSkills(member, nowMs);
      const wanted = wantedVariantShip(member, skills, ownBranch);
      if (wanted.kind) return wanted;
      return wantedSecondShip(member, skills, ownBranch) || wanted;
    }
    const rungs = hullRungs(member);
    if (rungs.length === 0) {
      // A career with no ladder (a PI pilot's whose corp has no ladder for it)
      // may still have a branch ship (the PI ship) to order.
      return wantedSecondShip(member, projectSkills(member, nowMs)) || { kind: null, reason: "NO_HULL_RUNGS" };
    }
    const skills = projectSkills(member, nowMs);
    if (!bestFlyableHull(member, skills)) {
      // A pilot that held a step keeps it when a plan gains a skill: rungs up
      // to the highest it held count as met on the fit's skills alone.
      const met = metRungs(member, rungs, skills);
      // The highest rung it flies that the corp can supply, else the highest
      // it flies with a usable fit (its order then shows what blocks it),
      // else the highest it flies, else the first.
      const descending = [...met].reverse();
      const rung = descending.find((entry) => usableFit(entry) && upgradeVerdict(member, entry).allowed &&
        onlineVerdict(member, entry, skills).ok) ||
        descending.find((entry) => usableFit(entry) && upgradeVerdict(member, entry).allowed) ||
        descending.find(usableFit) || met[met.length - 1] || rungs[0];
      const neverHadOne = careerHulls(member).length === 0 && !toPositiveInt(member.lossCount, 0);
      return { kind: neverHadOne ? "starter" : "replacement", rung };
    }
    // step rank. A higher step on a hull the member owns is a
    // step up too: with the same fit it only moves to that step ("restep",
    // no order), with another fit it is a refit.
    const ranked = careerHulls(member).map((hull) => ({ hull, rank: hullRank(member, hull) }));
    const owned = Math.max(-1, ...ranked.map((entry) => entry.rank));
    const above = rungs.filter((rung) => rung.index > owned);
    let own;
    if (above.length === 0) {
      own = { kind: null, reason: "NO_HULL_ABOVE" };
    } else {
      // A step it held counts on the fit's skills alone, as for a grounded
      // member (metRungs): flying its backup after a loss, a plan the CEO
      // raised since never orders it a step down (corp economy step 3b review).
      const flyable = metRungs(member, above, skills);
      if (flyable.length === 0) {
        own = { kind: null, reason: "NOT_TRAINED", next: describeRung(above[0]) };
      } else {
        const best = flyable[flyable.length - 1];
        const open = flyable.filter((rung) => usableFit(rung) && stepVerdict(member, ranked, rung).allowed &&
          onlineVerdict(member, rung, skills).ok);
        if (open.length > 0) return stepUp(member, ranked, open[open.length - 1]);
        const online = usableFit(best) ? onlineVerdict(member, best, skills, true) : { ok: true };
        if (!best.fit) own = { kind: null, reason: "NO_FIT", next: describeRung(best) };
        else if (best.closed) own = { kind: null, reason: "FIT_REFUSED", next: describeRung(best) };
        else if (!online.ok) own = { kind: null, reason: "FIT_WONT_ONLINE", next: { ...describeRung(best), detail: online.detail || null, fix: online.fix || null } };
        else {
          const verdict = stepVerdict(member, ranked, best);
          own = { kind: null, reason: verdict.reason || "UPGRADE_BLOCKED", next: { ...describeRung(best), blocked: verdict } };
        }
      }
    }
    // a Miner step with several fits: a ship of each.
    const variant = wantedMainVariant(member, skills, ranked);
    if (variant) return variant;
    // its own ship needs nothing now, so a branch's second ship
    // (a logistics pilot's salvage ship) may.
    return wantedSecondShip(member, skills) || own;
  }

  // whether the career's ladder has steps with several fits
  // (Miner variants). A ladder with one fit per step never does.
  function mainVariantLadder(member) {
    if (!hasVariants(member && member.careerRole)) return null;
    const rungs = hullRungs(member);
    return rungs.some((rung) => rung.variantOf) ? rungs : null;
  }

  // The fit a career hull carries: its rung's fit, else the fit its rung id names.
  function fitOfHull(member, hull) {
    const rung = ladders.getLadder(member.careerRole, member.corporationID)
      .find((entry) => entry.rungID === hull.rungID && entry.hullTypeID === hull.typeID);
    if (rung && rung.fit) return toPositiveInt(rung.fit.fittingID, 0);
    return variantFittingID(hull.rungID);
  }

  // Career hulls standing for the rungs of one step, strictly: a hull fitted
  // for that rung, or for the same fit at another step, on the same hull type.
  function strictCoverage(member, hulls, stepRungs) {
    const out = new Map();
    const used = new Set();
    for (const rung of stepRungs) {
      const fittingID = rung.fit ? toPositiveInt(rung.fit.fittingID, 0) : 0;
      const hull = hulls.find((entry) => !used.has(entry.hullID) && entry.typeID === rung.hullTypeID &&
        (entry.rungID === rung.rungID || (fittingID > 0 && fitOfHull(member, entry) === fittingID)));
      if (hull) {
        out.set(rung.rungID, hull);
        used.add(hull.hullID);
      }
    }
    return out;
  }

  // a Miner whose highest owned step has several fits gets a
  // ship of each (2026-11-11: a pilot owns every ship of its step).
  // { kind: "second", rung } for the next one it can be given, else null.
  function wantedMainVariant(member, skills, ranked) {
    const rungs = mainVariantLadder(member);
    if (!rungs) return null;
    const owned = Math.max(-1, ...ranked.map((entry) => entry.rank));
    if (owned < 0) return null;
    const group = stepsOf(rungs).find((entry) => entry.index === owned);
    if (!group || group.rungs.length < 2) return null;
    const covered = strictCoverage(member, careerHulls(member), group.rungs);
    const next = group.rungs.find((rung) => !covered.has(rung.rungID) && rungOpen(member, rung, skills));
    return next ? { kind: "second", rung: next } : null;
  }

  // the career hulls a complete Miner step makes spare: once
  // every usable fit of the highest step it owns a ship of is covered, the
  // real ships of lower steps that cover none of them. [] otherwise.
  function supersededMainHulls(member) {
    const rungs = mainVariantLadder(member);
    if (!rungs) return [];
    const hulls = careerHulls(member);
    const ranked = hulls.map((hull) => ({ hull, rank: hullRank(member, hull) }));
    const top = Math.max(-1, ...ranked.map((entry) => entry.rank));
    const group = stepsOf(rungs).find((entry) => entry.index === top);
    if (!group || group.rungs.length < 2) return [];
    const covered = strictCoverage(member, hulls, group.rungs);
    if (!group.rungs.filter(usableFit).every((rung) => covered.has(rung.rungID))) return [];
    const keep = new Set([...covered.values()].map((hull) => hull.hullID));
    return ranked.filter((entry) => entry.rank < top && !keep.has(entry.hull.hullID)).map((entry) => entry.hull);
  }

  // the next ship of a branch with variants (a Hauler pilot's):
  // one ship per fit of the step it has reached, the highest step with a
  // variant it can be given now. { kind, rung } or { kind: null, reason, next? }.
  function wantedVariantShip(member, skills, branchID) {
    const ladder = variantLadder(member, branchID);
    const steps = stepsOf(ladder);
    if (steps.length === 0) return { kind: null, reason: "NO_HULL_RUNGS" };
    const hulls = branchHulls(member, branchID);
    // The highest step with a variant it can be given now, and those variants.
    let target = null;
    let open = [];
    for (const group of [...steps].reverse()) {
      open = group.rungs.filter((rung) => rungOpen(member, rung, skills));
      if (open.length > 0) {
        target = group;
        break;
      }
    }
    if (target) {
      const owned = coverage(hulls, target.rungs, ladder);
      const next = open.find((rung) => !owned.has(rung.rungID));
      if (next) {
        // With no hull it can fly it is grounded: a starter or replacement order.
        if (bestFlyableHull(member, skills)) return { kind: "second", rung: next };
        const neverHadOne = hangarOf(member).length === 0 && !toPositiveInt(member.lossCount, 0);
        return { kind: neverHadOne ? "starter" : "replacement", rung: next };
      }
    }
    // Nothing to order: why, for the first variant not owned from the highest trained step up.
    const trained = [...steps].reverse().find((group) => group.rungs.some((rung) => training.requirementsMet(skills, rung.requirements)));
    for (const group of steps.filter((entry) => entry.step >= (trained ? trained.step : 1))) {
      const owned = coverage(hulls, group.rungs, ladder);
      for (const rung of group.rungs) {
        if (owned.has(rung.rungID)) continue;
        const blocked = variantBlocked(member, rung, skills, true);
        if (blocked) return blocked;
      }
    }
    return { kind: null, reason: "NO_HULL_ABOVE" };
  }

  // The fit a branch hull carries: the fit of the rung it was fitted for.
  function fitOfBranchHull(rungs, hull) {
    const rung = rungs.find((entry) => entry.rungID === hull.rungID && entry.hullTypeID === hull.typeID) ||
      rungs.find((entry) => entry.hullTypeID === hull.typeID);
    return rung && rung.fit ? toPositiveInt(rung.fit.fittingID, 0) : 0;
  }

  // the next second ship of the member's career's branches: the
  // highest rung above the one it owns that it can fly, with a usable fit
  // the corp lets it have. Taking it gives back the one it replaces. Null
  // when no branch ship is wanted. skipBranchID: a branch already looked at.
  function wantedSecondShip(member, skills, skipBranchID = null) {
    if (typeof ladders.getBranchLadder !== "function") return null;
    for (const branchID of branchIDsOf(member, skills)) {
      if (branchID === skipBranchID) continue;
      if (hasVariants(branchID)) {
        const wanted = wantedVariantShip(member, skills, branchID);
        if (wanted.kind) return wanted;
        continue;
      }
      const rungs = ladders.getBranchLadder(branchID, member.corporationID).filter((rung) => rung.hullTypeID);
      if (rungs.length === 0) continue;
      // A hull's rung is the one it was fitted for; a hull whose rung id the
      // ladder no longer has (renamed fits, older ladders) counts as the
      // lowest step on its hull type, as for the member's own ship.
      const ownedIndex = Math.max(-1, ...branchHulls(member, branchID).map((hull) => {
        const own = rungs.find((rung) => rung.rungID === hull.rungID && rung.hullTypeID === hull.typeID) ||
          rungs.find((rung) => rung.hullTypeID === hull.typeID);
        return own ? own.index : -1;
      }));
      let open = rungs.filter((rung) => rung.index > ownedIndex && rungOpen(member, rung, skills));
      // PI phase 5: a higher PI step that keeps the owned ship's fit is no new
      // ship (the fit carries on from the step below); only a changed fit is.
      if (branchID === "pi") {
        const ownedFits = new Set(branchHulls(member, branchID).map((hull) => variantFittingID(hull.rungID) || fitOfBranchHull(rungs, hull)).filter(Boolean));
        open = open.filter((rung) => !(rung.fit && ownedFits.has(toPositiveInt(rung.fit.fittingID, 0))));
      }
      if (open.length > 0) return { kind: "second", rung: open[open.length - 1] };
    }
    return null;
  }

  // whether the member may take a step. The corp's upgrade gate
  // judges a whole new ship (hull and fit); a refit or restep keeps the hull
  // the member owns, so only the step itself must be open. The refit order is
  // then planned for the modules it lacks, and shows what blocks it.
  function stepVerdict(member, ranked, rung) {
    if (stepUp(member, ranked, rung).kind === "upgrade") return upgradeVerdict(member, rung);
    if (rung.closed) return { allowed: false, reason: rung.closed.reason, detail: rung.closed.detail || null };
    return { allowed: true, reason: null };
  }

  // the way up to a step: a new hull ("upgrade"), or on a hull
  // the member owns the same fit ("restep") or a new one ("refit").
  function stepUp(member, ranked, rung) {
    const sameType = ranked.filter((entry) => entry.hull.typeID === rung.hullTypeID)
      .sort((left, right) => right.rank - left.rank);
    let same = sameType[0];
    if (!same) return { kind: "upgrade", rung };
    // a step with several fits (Miner variants) moves the ship
    // that already carries the fit, if it has one.
    if (rung.variantOf && rung.fit) {
      const fitted = sameType.find((entry) => fitOfHull(member, entry.hull) === toPositiveInt(rung.fit.fittingID, 0));
      if (fitted) same = fitted;
    }
    const ladder = ladders.getLadder(member.careerRole, member.corporationID);
    const from = ladder.find((entry) => entry.rungID === same.hull.rungID && entry.hullTypeID === same.hull.typeID && entry.index === same.rank) ||
      ladder.find((entry) => entry.index === same.rank) || null;
    const sameFit = Boolean(from && from.fit && rung.fit && from.fit.fittingID === rung.fit.fittingID);
    if (sameFit) return { kind: "restep", rung, hull: same.hull, fromRung: from };
    // A virtual hull (no item) cannot be refitted: a new ship comes instead.
    if (!same.hull.itemID) return { kind: "upgrade", rung };
    return { kind: "refit", rung, hull: same.hull, fromRung: from };
  }

  function describeRung(rung) {
    return {
      typeID: rung.hullTypeID, name: rung.hullName || rung.label, rungID: rung.rungID,
      // the step's label and the fit name it waits for.
      step: rung.label || null,
      // The saved fit's name, for the member line of a refused fit.
      fit: rung.fit && rung.fit.name ? rung.fit.name : null,
      ...(rung.closed && rung.closed.detail ? { detail: rung.closed.detail } : {}),
    };
  }

  function orderFor(wanted, current, nowMs) {
    if (!wanted.kind) return null;
    const rung = wanted.rung;
    if (current && current.kind === wanted.kind && current.rungID === rung.rungID && current.hullTypeID === rung.hullTypeID &&
      (wanted.kind !== "refit" || current.hullID === wanted.hull.hullID)) {
      return current;
    }
    return {
      kind: wanted.kind,
      rungID: rung.rungID,
      ...(rung.branchID ? { branchID: rung.branchID } : {}),
      // a refit names the ship and the step it is fitted for now.
      ...(wanted.kind === "refit" ? { hullID: wanted.hull.hullID, fromRungID: wanted.fromRung ? wanted.fromRung.rungID : null } : {}),
      hullTypeID: rung.hullTypeID,
      hullName: rung.hullName || rung.label || hullName(rung.hullTypeID),
      placedAtMs: nowMs,
    };
  }

  function sameOrder(left, right) {
    return JSON.stringify(left || null) === JSON.stringify(right || null);
  }

  // A purchase the market path left half done before ship orders: the member
  // paid, no hull came. Refunded once, with the purchase's own key.
  function refundStalePurchase(member, nowMs) {
    const pending = member.pendingPurchase;
    if (!pending) return member;
    const amount = Number(pending.price) || 0;
    if (amount > 0) {
      const refunded = wallets.post({
        characterID: member.characterID,
        key: `${pending.key}:refund`,
        amount,
        reason: `Refund: no ${pending.name || "hull"} came from the market`,
      });
      if (!refunded.success) {
        if (log) log.warn(`[PlayerCorpMembers] stale purchase ${pending.key} not refunded: ${refunded.errorMsg}`);
        return member;
      }
    }
    return { ...member, pendingPurchase: null, updatedAtMs: nowMs };
  }

  // ---- the member wallet cap (playerCorpWalletCap) ----

  // Every rung the member could be issued (its own ladder, or a Hauler pilot's
  // own ships; its branch ships), and its own ladder alone (a member that
  // flies none is capped at the cheapest of those). Usable fits only.
  function capRungs(member, skills) {
    const ownBranch = ownShipsBranchOf(member);
    const ladder = (ownBranch ? variantLadder(member, ownBranch) : hullRungs(member)).filter(usableFit);
    const branches = branchIDsOf(member, skills).filter((branchID) => branchID !== ownBranch)
      .flatMap((branchID) => variantLadder(member, branchID)).filter(usableFit);
    return { rungs: [...ladder, ...branches], ladder };
  }

  const walletCaps = createWalletCaps({
    rungsOf: capRungs,
    // canFly's test for a rung: the fit's own skills, and the fit goes online.
    flies: (member, skills, rung) => training.requirementsMet(skills, flightRequirements(rung)) && onlineVerdict(member, rung, skills).ok,
    estimate: (member, rung) => {
      const buying = purchasesOf();
      return buying ? estimateOf(buying, member, rung) : 0;
    },
    read: (member, rung) => {
      const buying = purchasesOf();
      return !buying || typeof buying.estimateRead !== "function" || buying.estimateRead(rung);
    },
    priced: () => {
      const buying = purchasesOf();
      return Boolean(buying && typeof buying.priced === "function" && buying.priced());
    },
    load: (characterID) => store.getMember(characterID),
    save: (member) => store.saveMember(member),
    setTimer,
    now,
    projectSkills,
    levelOf: typeof training.levelOf === "function" ? (skills, typeID) => training.levelOf(skills, typeID) : null,
    ladderKey: (corporationID) => (typeof ladders.revisionOf === "function" ? ladders.revisionOf(corporationID) : ""),
    log,
  });

  // The member looks at its ships: refunds a stale market purchase, places,
  // replaces or drops its ship order, and takes the kit when the corp has it.
  // Called when it docks at home and once per settled window. Its wallet cap
  // is worked out after it (at most hourly, or when what it stands on changed).
  async function reviewShip(characterID) {
    const id = toPositiveInt(characterID, 0);
    if (reviewsInFlight.has(id)) return refusal("PLAYER_CORP_SHIP_REVIEW_IN_FLIGHT");
    reviewsInFlight.add(id);
    try {
      return await runReview(id);
    } finally {
      reviewsInFlight.delete(id);
      walletCaps.update(id);
    }
  }

  async function runReview(characterID) {
    const stored = store.getMember(characterID);
    if (!stored || stored.state !== "active") return refusal("PLAYER_CORP_MEMBER_NOT_FOUND");
    const nowMs = now();
    // Corp economy step 3a: an order whose take already ended is
    // finished first, never taken again.
    const finished = await finishTaken(characterID, stored, nowMs);
    if (finished && finished.result) return finished.result;
    // a pickup trip over its hub wait limit, or with no kit to take, gives up first.
    const loaded = expirePickup(finished ? finished.member : stored, nowMs);
    let member = refundStalePurchase(loaded, nowMs);
    const corporationID = toPositiveInt(member.corporationID, 0);
    // The base is where the member lives (strays go back there); the hub is
    // where the corp keeps its stock (orders are placed and kits taken there).
    // Both are the HQ until members live at other operation centers.
    const dockedAtBase = dockedAtHome(member, baseOf(member));
    const docked = dockedAtHome(member, hubOf(corporationID, member));
    gatherShips(member);
    // ships the member no longer flies go back while it is home.
    if (dockedAtBase && returnShip) {
      const swept = await returnStray(member, nowMs);
      if (swept.member !== member) {
        // the row may have been written while the ships went
        // back; build on it, keeping the refund already posted above.
        const fresh = store.getMember(characterID);
        if (!fresh || fresh.state !== "active") return refusal("PLAYER_CORP_MEMBER_NOT_FOUND");
        const gone = new Set(swept.returned.map((hull) => hull.hullID));
        let next = {
          ...fresh,
          pendingPurchase: member.pendingPurchase,
          hangar: hangarOf(fresh).filter((hull) => !gone.has(hull.hullID)),
          updatedAtMs: nowMs,
        };
        const chosen = swept.member.activeHullID || null;
        if (chosen !== (member.activeHullID || null) && hangarOf(next).some((hull) => hull.hullID === chosen)) {
          next = { ...next, activeHullID: chosen };
        } else if (gone.has(next.activeHullID)) {
          const best = bestFlyableHull(next, projectSkills(next, nowMs));
          next = { ...next, activeHullID: best ? best.hullID : null };
        }
        member = next;
      }
    }
    // Orders are placed at the base too (step 6): a remote pilot gets its
    // replacement or upgrade, and the pickup trip fetches the ship.
    const placing = dockedAtBase || docked;
    // Corp economy step 3a: an order whose take ended stands
    // (finishTaken finishes it once the member is docked).
    const kept = finishingOrder(member);
    let wanted = placing && !kept ? wantedOrder(member, nowMs) : null;
    // a higher step with the fit its ship already carries: the
    // ship only moves to that step; then look again.
    for (let guard = 0; wanted && wanted.kind === "restep" && guard < 50; guard += 1) {
      member = {
        ...member,
        hangar: hangarOf(member).map((hull) => (hull.hullID === wanted.hull.hullID ? { ...hull, rungID: wanted.rung.rungID } : hull)),
        updatedAtMs: nowMs,
      };
      wanted = wantedOrder(member, nowMs);
    }
    // Away from the base and the hub the order stands as it is.
    const order = kept || (placing ? orderFor(wanted, member.shipOrder || null, nowMs) : member.shipOrder || null);
    if (!sameOrder(order, member.shipOrder) || member !== loaded) {
      member = withStoredWhereabouts({ ...member, shipOrder: order, updatedAtMs: nowMs });
      const saved = save(member);
      if (!saved.success) return saved;
      publish(member);
    }
    if (!order) {
      member = settlePickup(characterID, member, nowMs);
      return { success: true, data: { member, order: null, reason: wanted ? wanted.reason : "PLAYER_CORP_MEMBER_NOT_HOME" } };
    }
    if (!docked || !takeKit || kept) {
      member = settlePickup(characterID, member, nowMs);
      return { success: true, data: { member, order, taken: false } };
    }
    // (P2-3): with a work queue the kit is the queue's to hand
    // out; only a pickup trip it started is taken here, on arrival.
    if (onQueue() && !member.pickup) {
      member = settlePickup(characterID, member, nowMs);
      return { success: true, data: { member, order, taken: false, queued: true } };
    }
    const status = orderStatus(member);
    if (!status || !status.ready) {
      member = settlePickup(characterID, member, nowMs);
      return { success: true, data: { member, order, taken: false, status } };
    }
    const { taken, order: takenOrder } = await takeOrderKit(characterID, member, order);
    if (!taken || taken.success !== true) {
      if (log) log.warn(`[PlayerCorpMembers] ${characterID} could not take its ${order.hullName}: ${taken && taken.errorMsg}`);
      return taken || refusal("PLAYER_CORP_KIT_NOT_TAKEN");
    }
    const fitted = await fitTaken(characterID, takenOrder, taken.data, nowMs);
    if (fitted && fitted.success && fitted.data && fitted.data.member) {
      fitted.data.member = settlePickup(characterID, fitted.data.member, nowMs);
    }
    return fitted;
  }

  // Step 6: starts (or ends) the pickup trip after a review changed the order:
  // a ready order sends a remote pilot to the hub, a closed one sends it back
  // to its base with the new ship. Only for members on or near a trip.
  // Never throws; returns the member as it is stored now.
  function settlePickup(characterID, member, nowMs) {
    try {
      const stored = store.getMember(characterID) || member;
      if (!stored || stored.state !== "active" || (!stored.pickup && (onQueue() || !pickupOf(stored)))) return member;
      const next = followHome(stored, toPositiveInt(stored.corporationID, 0), nowMs);
      if (next === stored) return stored;
      const saved = save(next);
      if (!saved.success) {
        if (log) log.warn(`[PlayerCorpMembers] pickup trip of ${characterID} not saved: ${saved.errorMsg}`);
        return stored;
      }
      publish(next);
      return next;
    } catch (error) {
      if (log) log.warn(`[PlayerCorpMembers] pickup trip of ${characterID} failed: ${error.message}`);
      return member;
    }
  }

  // A kit taken and fitted (deps.takeKit's data: { itemID, typeID, name,
  // moduleItemIDs }): the ship joins the member's hangar as its active ship,
  // and the order closes. After an upgrade the old real ships go back to the
  // corp (deps.returnShip strips and repackages them into Assets).
  async function fitTaken(characterID, takenOrder, taken, nowMs) {
    let latest = store.getMember(characterID);
    if (!latest) return refusal("PLAYER_CORP_MEMBER_NOT_FOUND");
    let order = takenOrder;
    // Corp economy step 3a: the member buys the kit before the
    // row is saved, once: the taken ship is recorded on the order first, so a
    // refused charge, a failed save or a crash after it is finished by the
    // next review (finishTaken), never taken again. A paid order is not
    // charged again.
    let purchase = null;
    const paidLine = paidOrder(latest, order) ? boughtLineOf(latest, order) : null;
    if (paidLine) {
      purchase = paidLine.key ? { key: paidLine.key, ...(paidLine.price !== undefined ? { price: roundIsk(paidLine.price) } : {}),
        atMs: toPositiveInt(paidLine.atMs, nowMs) } : null;
    } else if (charging()) {
      const recorded = recordShip(latest, order, taken);
      if (!recorded.success) return recorded;
      ({ member: latest, order } = recorded.data);
      const bought = buyTaken(latest, order, taken);
      // Second review (N9): a kit over the debt cap waits, its ship recorded on
      // the order; a later docked review charges it (finishTaken).
      if (bought && bought.success !== true && bought.errorMsg === "PLAYER_CORP_DEBT_CAP") {
        return { success: true, data: { member: latest, order, waiting: "DEBT_CAP", taken: false } };
      }
      if (bought && bought.success !== true) return bought;
      purchase = bought && bought.data && bought.data.key
        ? { key: bought.data.key, price: roundIsk(bought.data.price), atMs: toPositiveInt(bought.data.atMs, nowMs) } : null;
    }
    // a branch's second ship joins the hangar beside the
    // member's own ship, which stays active; it replaces the branch's older
    // ship, never the member's own.
    const branchID = order.branchID || null;
    // a Hauler ship is one of several of its step; what it
    // replaces is worked out per step (returnStray).
    const variant = Boolean(branchID) && hasVariants(branchID);
    // a ship for one of a Miner step's several fits; its lower
    // steps' ships go back once the step's fits are all owned (returnStray).
    const mainVariant = !branchID && /_f\d+$/.test(String(order.rungID || "")) && Boolean(mainVariantLadder(latest));
    // a refit keeps its ship; the ship now stands for the step.
    if (order.kind === "refit") {
      let refitted = {
        ...latest,
        shipOrder: null,
        hangar: hangarOf(latest).map((hull) => (hull.hullID === order.hullID ? { ...hull, rungID: order.rungID } : hull)),
        updatedAtMs: nowMs,
      };
      refitted = withRefitFlown(refitted, order.hullID, nowMs);
      const saved = save(refitted);
      if (!saved.success) return saved;
      publish(refitted);
      const hull = hangarOf(refitted).find((entry) => entry.hullID === order.hullID) || null;
      return { success: true, data: { member: refitted, order, hull, returned: [], taken: true } };
    }
    const added = addHull({ ...latest, shipOrder: null }, {
      typeID: taken.typeID || order.hullTypeID,
      name: taken.name || order.hullName,
      source: HULL_SOURCE_ISSUED,
      itemID: taken.itemID,
      ...(purchase ? { purchase } : {}),
      ...(branchID ? { branchID, rungID: order.rungID } : { rungID: order.rungID }),
    // a Miner's second fit of its step joins beside its ship.
    }, nowMs, !branchID && order.kind !== "second" && !(activeHull(latest) && isBusy(latest, activeHull(latest))));
    let next = added.member;
    const replaced = [];
    if (((order.kind === "upgrade" && !mainVariant) || (branchID && !variant)) && returnShip) {
      // Corp economy step 3b review, 2026-11-21: a ship the
      // member no longer owns (one given back by a try whose row save failed)
      // leaves the row; it is never kept, flown or given back again.
      next = withoutGoneShips(next, added.hull.hullID);
      // Corp economy step 3b, E6a: one older ship stays as the
      // backup; a paid order adopted later (finishTaken) comes through here too.
      // On a tie the ship it flew before the upgrade stays.
      const backup = !branchID && keepsBackup(next)
        ? topRanked(next, backupCandidates(next).filter((hull) => hull.hullID !== added.hull.hullID),
          latest.activeHullID || null) : null;
      for (const hull of hangarOf(next)) {
        if (hull.hullID === added.hull.hullID || !isRealShip(hull)) continue;
        if ((hull.branchID || null) !== branchID) continue;
        if (backup && hull.hullID === backup.hullID) continue;
        // a ship a courier flies stays until it lands.
        if (isBusy(next, hull)) continue;
        const returned = await returnShip(next, hull);
        if (returned && returned.success) {
          replaced.push(hull);
          next = { ...next, hangar: hangarOf(next).filter((entry) => entry.hullID !== hull.hullID) };
        } else if (log) {
          log.warn(`[PlayerCorpMembers] old ${hull.name} of ${characterID} not returned: ${returned && returned.errorMsg}`);
        }
      }
    }
    if (variant || mainVariant) {
      const swept = await returnStray(next, nowMs);
      next = swept.member;
      replaced.push(...swept.returned);
    }
    next = withStoredWhereabouts(next);
    const saved = save(next);
    if (!saved.success) return saved;
    publish(next);
    return { success: true, data: { member: next, order, hull: added.hull, returned: replaced, taken: true } };
  }

  // Corp economy step 3a: takes the order's kit. While kits are
  // bought, what the member owned at the station is pinned on the order before
  // anything moves (deps.takeKit calls pinOwned once per station; a retry
  // reads it back), so nothing it owned is charged and every try prices the
  // same. Resolves { taken, order } with the order as it now stands.
  async function takeOrderKit(characterID, member, order) {
    if (!charging()) return { taken: await takeKit(member, order), order };
    let current = order;
    const pinOwned = (stationID, lines) => {
      const latest = store.getMember(characterID);
      if (!latest || !latest.shipOrder || !sameOrder(bareOrder(latest.shipOrder), bareOrder(order))) return false;
      const shipOrder = { ...latest.shipOrder, owned: { ...(latest.shipOrder.owned || {}), [stationID]: lines } };
      const saved = save({ ...latest, shipOrder });
      if (!saved.success) return false;
      current = shipOrder;
      return true;
    };
    const taken = await takeKit(member, order, { pinOwned });
    return { taken, order: current };
  }

  // The kit's charge (synchronous, so the row read above is still the one
  // saved): null when ships are free, else the wallet's answer.
  function buyTaken(member, order, taken) {
    const buying = purchasesOf();
    if (!buying || typeof buying.buyKit !== "function") return null;
    try {
      // Second review (N9, E11): what passes the debt cap is written off only
      // for a member with no ship it can fly now (the taken ship is not on
      // its row yet), whatever the order's kind: one that lost its ship while
      // an upgrade waited at the cap is shipless too.
      const shipless = !bestFlyableHull(member, projectSkills(member, now()));
      return buying.buyKit(member, order, { ...(taken || {}), ship: shipRecordOf(order, taken), shipless });
    } catch (error) {
      if (log) log.warn(`[PlayerCorpMembers] kit of ${member.characterID} not charged: ${error.message}`);
      return refusal("PLAYER_CORP_KIT_NOT_BOUGHT");
    }
  }

  // Whether kits are bought (corp economy step 3a); free otherwise.
  function charging() {
    const buying = purchasesOf();
    return Boolean(buying && typeof buying.buyKit === "function");
  }

  // The paid order's bought line ({ key, price, atMs, ship? }, or { key } when
  // it has left the list), or null.
  function boughtLineOf(member, order) {
    const buying = purchasesOf();
    if (!buying || typeof buying.boughtOf !== "function") return { key: null };
    try {
      return buying.boughtOf(member, order) || { key: null };
    } catch (_) {
      return { key: null };
    }
  }

  // What a take ended with, as recorded: the ship and what its price reads.
  function shipRecordOf(order, taken = {}) {
    if (order && order.ship && toPositiveInt(order.ship.itemID, 0)) return order.ship;
    return {
      itemID: toPositiveInt(taken.itemID, 0),
      stationID: toPositiveInt(taken.stationID, 0),
      typeID: toPositiveInt(taken.typeID, 0) || toPositiveInt(order && order.hullTypeID, 0),
      contents: Array.isArray(taken.contents) ? taken.contents : [],
      ...(Array.isArray(taken.owned) ? { owned: taken.owned } : {}),
      ...(Array.isArray(taken.before) ? { before: taken.before } : {}),
    };
  }

  // Corp economy step 3a, 2026-11-21: records the taken ship on
  // the stored order before the charge, so the charge and the hangar row can
  // always be finished (finishTaken). The order already replaced: nothing to
  // record. Resolves { member, order } as they now stand.
  function recordShip(latest, order, taken) {
    const ship = shipRecordOf(order, taken);
    const current = latest.shipOrder;
    if (!ship.itemID || (order.ship && toPositiveInt(order.ship.itemID, 0)) || !current ||
      !sameOrder(bareOrder(current), bareOrder(order))) {
      return { success: true, data: { member: latest, order } };
    }
    const next = { ...latest, shipOrder: { ...current, ship } };
    const saved = save(next);
    if (!saved.success) return saved;
    return { success: true, data: { member: next, order: { ...order, ship } } };
  }

  // Corp economy step 3a, 2026-11-21: an order whose take ended
  // (its ship recorded, or its kit paid) but whose hangar row never landed (a
  // refused charge, a failed save or a crash after the take). It is finished
  // here, never taken again: the ship's modules sit in its slots, so a new
  // take would draw a second set from the corp (or, with several offices,
  // take at another one and strand the ship). Whatever the rung or doctrine
  // says now, a ship that still stands is adopted onto the row as fitTaken
  // adds a taken one, charged unless already paid; a ship that is gone
  // (destroyed) closes the order with a warning, and the review places a new
  // one. Only while the member is docked; until then the order stands.
  // Resolves null (nothing to finish now), { result } (finished, or a write
  // that failed), or { member } (the order closed).
  async function finishTaken(characterID, member, nowMs) {
    const order = finishingOrder(member);
    if (!order || stateOf(member) !== MEMBER_STATE_DOCKED) return null;
    const ship = takenShipOf(member, order);
    const refit = order.kind === "refit";
    const onRow = refit ? hangarOf(member).find((hull) => hull.hullID === order.hullID)
      : ship && hangarOf(member).find((hull) => toPositiveInt(hull.itemID, 0) === toPositiveInt(ship.itemID, 0));
    let why = null;
    if (!ship) why = "its ship was never recorded";
    else if (refit && !onRow) why = "its ship is gone";
    else if (!refit && onRow) why = "its ship is already in its hangar";
    else {
      let stands;
      try {
        stands = shipStands(member, refit ? { itemID: onRow.itemID, typeID: onRow.typeID } : ship);
      } catch (_) {
        stands = null;
      }
      if (stands === null) return { result: refusal("PLAYER_CORP_TAKEN_SHIP_UNREADABLE") };
      if (!stands) why = "its ship is gone";
    }
    if (why) {
      if (log) log.warn(`[PlayerCorpMembers] ${characterID}'s ${order.hullName || "ship"} order closed: ${why}`);
      const next = { ...member, shipOrder: null, updatedAtMs: nowMs };
      const saved = save(next);
      if (!saved.success) return { result: saved };
      publish(next);
      return { member: next };
    }
    const stationID = toPositiveInt(ship.stationID, 0);
    const pinned = order.owned && typeof order.owned === "object" ? order.owned[stationID] : null;
    const owned = Array.isArray(ship.owned) ? ship.owned : pinned;
    const taken = {
      itemID: toPositiveInt(ship.itemID, 0), typeID: toPositiveInt(ship.typeID, 0) || toPositiveInt(order.hullTypeID, 0),
      name: order.hullName, stationID, contents: Array.isArray(ship.contents) ? ship.contents : [],
      ...(Array.isArray(owned) ? { owned } : {}), ...(Array.isArray(ship.before) ? { before: ship.before } : {}),
      ...(refit ? { refit: true } : {}),
    };
    const fitted = await fitTaken(characterID, order, taken, nowMs);
    if (fitted && fitted.success && fitted.data && fitted.data.member) {
      fitted.data.member = settlePickup(characterID, fitted.data.member, nowMs);
    }
    // Waiting at the debt cap (second review, N9): the review goes on with the
    // order standing, so pickups, strays and the rest still run.
    if (fitted && fitted.success && fitted.data && fitted.data.waiting) {
      const kept = await keptAtCap(characterID, fitted.data.member, nowMs);
      return kept || { member: fitted.data.member, waiting: fitted.data.waiting };
    }
    return { result: fitted };
  }

  // A taken kit waiting at the debt cap: the first wait is stamped on the
  // order; after KEPT_CAP_WAIT_MS the ship goes back to the corp (as a kicked
  // member's waiting ship does) and the order closes, so the review places a
  // new one, which the cap check holds before anything is taken. A refit's
  // ship is the member's own and keeps waiting. Resolves null (still waiting)
  // or { member } (the order closed, or the stamp saved).
  async function keptAtCap(characterID, member, nowMs) {
    const order = member && member.shipOrder;
    if (!order || order.kind === "refit") return null;
    const since = toPositiveInt(order.capWaitSinceMs, 0);
    if (!since) {
      const next = { ...member, shipOrder: { ...order, capWaitSinceMs: nowMs } };
      const saved = save(next);
      return saved.success ? { member: next, waiting: "DEBT_CAP" } : null;
    }
    if (nowMs - since < KEPT_CAP_WAIT_MS || !returnShip) return null;
    const ship = takenShipOf(member, order);
    const itemID = toPositiveInt(ship && ship.itemID, 0);
    if (!itemID) return null;
    let returned;
    try {
      returned = await returnShip(member, {
        hullID: `order:${itemID}`, itemID, typeID: toPositiveInt(ship.typeID, 0) || toPositiveInt(order.hullTypeID, 0),
        name: order.hullName || "ship", source: HULL_SOURCE_ISSUED,
      });
    } catch (error) {
      returned = { success: false, errorMsg: error.message };
    }
    if (!returned || !returned.success) {
      if (log) log.warn(`[PlayerCorpMembers] ${characterID}'s ${order.hullName || "ship"} waiting at the debt cap not returned: ${returned && returned.errorMsg}`);
      return null;
    }
    // Returned first, then the order closes: a failed save leaves an order
    // whose ship is no longer the member's, which finishTaken closes as gone.
    if (log) log.warn(`[PlayerCorpMembers] ${characterID}'s ${order.hullName || "ship"} waited at the debt cap for a day: its kit went back to the corp and its order closed`);
    const latest = store.getMember(characterID) || member;
    const next = { ...latest, shipOrder: null, updatedAtMs: nowMs };
    const saved = save(next);
    if (!saved.success) return null;
    publish(next);
    return { member: next };
  }

  function isRealShip(hull) {
    return Boolean(hull && hull.itemID) && (hull.source === HULL_SOURCE_ISSUED || hull.source === HULL_SOURCE_CORP);
  }

  // ---- dynamicCorp: the backup ship (corp economy step 3b, E6a, 2026-11-21) ----
  //
  // A member whose own ladder has one fit per step keeps one older ship when
  // it upgrades: the best-ranked of its other real career ships (among equals
  // the one it was flying, then the newest) stays as its backup, the rest go
  // back (fitTaken), so a later upgrade gives back the older backup. Only a
  // ship the member still owns counts (withoutGoneShips). After a loss the pod lands and
  // the member flies the backup (arrive: bestFlyableHull) while the upgrade
  // order for its step comes, bought as any upgrade is (or waiting at the debt
  // cap). A Miner ladder with several fits a step, a Hauler pilot's ships and
  // a branch's ships keep their own returns (returnStray, supersededMainHulls).
  // Nothing is charged or credited for the backup.
  function keepsBackup(member) {
    return !ownShipsBranchOf(member) && !mainVariantLadder(member);
  }

  // The best-ranked of the member's hulls (its ladder's step), or null. Among
  // equals the one flown (activeHullID, the member's by default) wins, then
  // the newest (decided 2026-11-21).
  function topRanked(member, hulls, activeHullID = member && member.activeHullID) {
    let best = null;
    const flown = (hull) => Boolean(activeHullID) && hull.hullID === activeHullID;
    for (const hull of hulls) {
      const rank = hullRank(member, hull);
      const better = !best || rank > best.rank || (rank === best.rank && !flown(best.hull) &&
        (flown(hull) || (hull.acquiredAtMs || 0) > (best.hull.acquiredAtMs || 0)));
      if (better) best = { hull, rank };
    }
    return best ? best.hull : null;
  }

  // The member's backup ship: the best-ranked real career ship after the one
  // it ranks first (its main ship), or null. Shown, never stored: a backup
  // flying after a loss is the member's ship again.
  function backupHullOf(member) {
    if (!keepsBackup(member)) return null;
    const hulls = careerHulls(member);
    const main = topRanked(member, hulls);
    return topRanked(member, backupCandidates(member).filter((hull) => hull !== main));
  }

  // The ships that may be a backup: real career ships of a step of the
  // member's own ladder (review, N9: an old Iteron kept from an industrial
  // career is no combat member's backup; it goes back on the upgrade).
  function backupCandidates(member) {
    return careerHulls(member).filter((hull) => isRealShip(hull) && hullRank(member, hull) >= 0);
  }

  // The member without the ships it took (HULL_SOURCE_ISSUED) that it no
  // longer owns (deps.shipStands says false: given back, destroyed, or now
  // another pilot's), the same member when none (corp economy step 3b
  // review, 2026-11-21). An unreadable answer (null) keeps the ship. A
  // corp-issued hull is the corp's, so it is not asked about, nor keepHullID
  // (the ship just taken). Never throws.
  function withoutGoneShips(member, keepHullID = null) {
    const gone = new Set();
    for (const hull of hangarOf(member)) {
      if (hull.source !== HULL_SOURCE_ISSUED || !hull.itemID || hull.hullID === keepHullID) continue;
      let stands;
      try {
        stands = shipStands(member, { itemID: hull.itemID, typeID: hull.typeID });
      } catch (_) {
        stands = null;
      }
      if (stands === false) gone.add(hull.hullID);
    }
    if (gone.size === 0) return member;
    if (log) log.warn(`[PlayerCorpMembers] ${member.characterID}: ${gone.size} ship(s) it no longer owns left its hangar row`);
    const activeHullID = gone.has(member.activeHullID) ? null : member.activeHullID || null;
    return { ...member, hangar: hangarOf(member).filter((hull) => !gone.has(hull.hullID)), activeHullID };
  }

  // A refit of the backup (stepUp refits the highest-ranked ship of the
  // step's hull type, which is the backup when the active ship is of another
  // type): once it ranks above the active ship the member flies it, and the
  // ship it flew is the backup. A ship a courier flies stays the active one.
  function withRefitFlown(member, hullID, nowMs) {
    if ((member.activeHullID || null) === hullID) return member;
    const active = activeHull(member);
    if (active && (active.branchID || isBusy(member, active))) return member;
    const best = bestFlyableHull(member, projectSkills(member, nowMs));
    return best && best.hullID === hullID ? { ...member, activeHullID: hullID } : member;
  }

  // the branch hulls a complete step makes spare: once every
  // usable variant of the highest step it owns a ship of is covered, the
  // hulls that cover none of them. [] while that step is not complete.
  function supersededHulls(member, branchID) {
    const ladder = variantLadder(member, branchID);
    const hulls = branchHulls(member, branchID);
    for (const group of [...stepsOf(ladder)].reverse()) {
      const owned = coverage(hulls, group.rungs, ladder);
      if (owned.size === 0) continue;
      if (!group.rungs.filter(usableFit).every((rung) => owned.has(rung.rungID))) return [];
      const keep = new Set([...owned.values()].map((hull) => hull.hullID));
      return hulls.filter((hull) => !keep.has(hull.hullID));
    }
    return [];
  }

  // gives back the real ships a member no longer flies: a Hauler
  // pilot's occupation ship once it has a Hauler ship, Hauler ships of a pilot
  // that is no longer a Hauler, and Hauler ships a complete higher step
  // replaced. A Hauler pilot's active ship is then a Hauler ship. Returns
  // { member, returned: [hull] }, the same member when nothing changed.
  // Never throws.
  async function returnStray(member, nowMs) {
    if (!returnShip) return { member, returned: [] };
    const own = ownShipsBranchOf(member);
    const stray = [];
    const seen = new Map();
    const busy = (hull) => isBusy(member, hull, seen);
    for (const hull of hangarOf(member)) {
      if (!isRealShip(hull) || busy(hull)) continue;
      // An Industrial ship of a Hauler pilot, once it has a Hauler ship.
      if (!hull.branchID && own && branchHulls(member, own).length > 0) stray.push(hull);
      // A Hauler ship of a pilot that is no longer a Hauler.
      else if (hull.branchID && ownsShips(hull.branchID) && hull.branchID !== own) stray.push(hull);
    }
    if (own) {
      for (const hull of supersededHulls(member, own)) if (isRealShip(hull) && !busy(hull) && !stray.includes(hull)) stray.push(hull);
    }
    // a Miner's ships of a lower step once its step's fits are all owned.
    for (const hull of supersededMainHulls(member)) if (isRealShip(hull) && !busy(hull) && !stray.includes(hull)) stray.push(hull);
    let next = member;
    const returned = [];
    for (const hull of stray) {
      let result = null;
      try {
        result = await returnShip(next, hull);
      } catch (error) {
        result = { success: false, errorMsg: error.message };
      }
      if (result && result.success) {
        returned.push(hull);
        next = { ...next, hangar: hangarOf(next).filter((entry) => entry.hullID !== hull.hullID) };
      } else if (log) {
        log.warn(`[PlayerCorpMembers] old ${hull.name} of ${member.characterID} not returned: ${result && result.errorMsg}`);
      }
    }
    // Only a Hauler pilot's active ship, or one that just went back, is
    // picked again; other members keep theirs as before.
    const active = activeHull(next);
    const wentBack = returned.some((hull) => hull.hullID === member.activeHullID);
    // A ship a courier flies stays the active one.
    if ((wentBack || (own && (!active || !active.branchID))) && !(active && busy(active))) {
      const best = bestFlyableHull(next, projectSkills(next, nowMs));
      const activeHullID = best ? best.hullID : null;
      if (activeHullID !== (next.activeHullID || null)) next = { ...next, activeHullID };
    }
    return { member: next === member ? member : { ...next, updatedAtMs: nowMs }, returned };
  }

  // ---- corp-issued hulls ----

  // On kick: every real ship goes back to the corp. A CEO-issued hull (corp
  // owned) moves back at once; a ship the member took and fitted is stripped
  // and repackaged into Assets by deps.returnShip, which runs after the row is
  // saved (`returning` lists them). A hull that cannot go back stays listed on
  // the departed row so it can be found.
  function returnAllIssuedHulls(member) {
    let next = member;
    const returned = [];
    const failed = [];
    const returning = [];
    const drop = (hull) => {
      next = { ...next, hangar: hangarOf(next).filter((entry) => entry.hullID !== hull.hullID) };
      if (next.activeHullID === hull.hullID) next = { ...next, activeHullID: null };
    };
    for (const hull of hangarOf(member)) {
      if (hull.source === HULL_SOURCE_ISSUED && hull.itemID) {
        if (!returnShip) {
          failed.push({ itemID: hull.itemID, errorMsg: "PLAYER_CORP_SHIP_RETURN_UNAVAILABLE" });
          continue;
        }
        returning.push(hull);
        drop(hull);
        continue;
      }
      if (hull.source !== HULL_SOURCE_CORP) continue;
      const result = home.returnHull(member.corporationID, hull.itemID, hull.division);
      if (result.success) {
        returned.push(hull.itemID);
        drop(hull);
      } else {
        failed.push({ itemID: hull.itemID, errorMsg: result.errorMsg });
      }
    }
    // Corp economy step 3 (N9 review): a kit taken but not yet on the row (its
    // charge waits at the debt cap, or a save failed) lives only on the order's
    // ship. It goes back with the rest; a kicked member keeps no ship of the
    // corp's, paid or not (E12: its debt is ignored, as for its row's ships).
    const order = member.shipOrder || null;
    const taken = order && order.kind !== "refit" ? takenShipOf(member, order) : null;
    const takenID = toPositiveInt(taken && taken.itemID, 0);
    if (takenID && !hangarOf(member).some((hull) => toPositiveInt(hull.itemID, 0) === takenID)) {
      if (returnShip) {
        returning.push({
          hullID: `order:${takenID}`, itemID: takenID, typeID: toPositiveInt(taken.typeID, 0) || toPositiveInt(order.hullTypeID, 0),
          name: order.hullName || "ship", source: HULL_SOURCE_ISSUED,
        });
        next = { ...next, shipOrder: null };
      } else {
        failed.push({ itemID: takenID, errorMsg: "PLAYER_CORP_SHIP_RETURN_UNAVAILABLE" });
      }
    }
    return { member: next, returned, failed, returning };
  }

  // Gives the listed ships back (after a kick). Never throws.
  function returnShips(member, hulls) {
    return Promise.all(hulls.map((hull) => Promise.resolve()
      .then(() => returnShip(member, hull))
      .then((result) => {
        if ((!result || !result.success) && log) {
          log.warn(`[PlayerCorpMembers] ship ${hull.itemID} of departed ${member.characterID} not returned: ${result && result.errorMsg}`);
        }
        return result;
      })
      .catch((error) => {
        if (log) log.warn(`[PlayerCorpMembers] ship ${hull.itemID} of departed ${member.characterID} not returned: ${error.message}`);
        return { success: false, errorMsg: error.message };
      })));
  }

  // ---- losses ----

  // The active hull is lost; the member flies its pod home. A corp hull's
  // item leaves the world. details.key (an idle window's key) is kept on
  // lastLoss so the window can tell its loss was already recorded.
  // details.hullItemID names the hull that died when it is not the active one
  // (an on-grid salvage hull is a branch's second ship): that hull is lost and
  // the active one stays.
  function settleRecordedLoss(member, details, source) {
    const route = details.issuedLoss;
    const ownerID = source === HULL_SOURCE_CORP ? member.corporationID : member.characterID;
    if (![HULL_SOURCE_CORP, HULL_SOURCE_ISSUED].includes(source) || !details.key ||
        route.characterID !== member.characterID || route.ownerID !== ownerID || route.itemID !== details.hullItemID) {
      return refusal("PLAYER_CORP_LOSS_CUSTODY_MISMATCH");
    }
    return home.settleIssuedHullLoss(route, `corp-issued-loss:${details.key}:${route.itemID}`);
  }

  function recordLoss(member, details = {}) {
    if (details.issuedLoss && member.lastLoss?.key === details.key) {
      if (member.lastLoss.hullItemID !== details.hullItemID || member.lastLoss.typeID !== details.issuedLoss.typeID ||
          hangarOf(member).some(hull => hull.itemID === details.hullItemID)) return refusal("PLAYER_CORP_LOSS_CUSTODY_MISMATCH");
      const settled = settleRecordedLoss(member, details, member.lastLoss.source);
      return settled.success ? { success: true, replayed: true } : settled;
    }
    if (stateOf(member) === MEMBER_STATE_PODDED) return refusal("PLAYER_CORP_MEMBER_PODDED");
    const hullItemID = toPositiveInt(details.hullItemID, 0);
    const hull = hullItemID
      ? hangarOf(member).find((entry) => toPositiveInt(entry.itemID, 0) === hullItemID) || null
      : activeHull(member);
    if (!hull) return refusal("PLAYER_CORP_MEMBER_NO_SHIP");
    // The pod flies to the member's base (its operation center, else the HQ).
    const target = baseOf(member) || home.resolve(toPositiveInt(member.corporationID, 0));
    if (!target) return refusal("PLAYER_CORP_HOME_REQUIRED");
    if (details.issuedLoss) {
      if (hull.typeID !== details.issuedLoss.typeID) return refusal("PLAYER_CORP_LOSS_CUSTODY_MISMATCH");
      const settled = settleRecordedLoss(member, details, hull.source);
      if (!settled.success) return settled;
    } else if ((hull.source === HULL_SOURCE_CORP || hull.source === HULL_SOURCE_ISSUED) && hull.itemID) {
      // The real ship leaves the world with what is fitted to it.
      const owner = hull.source === HULL_SOURCE_CORP ? member.corporationID : member.characterID;
      const destroyed = home.destroyIssuedHull(owner, hull.itemID);
      if (!destroyed.success && log) {
        log.warn(`[PlayerCorpMembers] lost corp hull ${hull.itemID} was not removed: ${destroyed.errorMsg}`);
      }
    }
    const nowMs = now();
    // The lost ship's step counts as held: restep and refit rewrite a hull's
    // step without touching the record, and a member from before the record
    // has none.
    const lostRank = hull.branchID ? -1 : hullRank(member, hull);
    const heldBefore = heldIndexOf(member);
    const heldNow = Math.max(heldBefore, lostRank);
    const lostIn = toPositiveInt(details.solarSystemID, 0) ||
      toPositiveInt(member.movement && member.movement.fromSystemID, 0) ||
      toPositiveInt(member.homeSystemID, 0) || null;
    // Item 87 fixR14: the trip a lost ship was flying ends with it. The work-trip marker would otherwise
    // outlive the trip record the loss release abandons: the pod flew to the old stop and stayed, and the
    // member could not move, relocate or take a kit (PLAYER_CORP_MEMBER_ON_TRIP). The pod replaces the
    // trip's movement, so the marker goes with it, here at the one place the row's movement is replaced.
    const { workTrip: _lostWorkTrip, ...bare } = member;
    // Corp economy step 3a: an order whose take ended (its ship
    // waits in the member's hangar, maybe paid for) stays for the next review
    // to adopt; a refit of the lost ship closes.
    const finishing = finishingOrder(member);
    const keptOrder = finishing && !(finishing.kind === "refit" && finishing.hullID === hull.hullID) ? finishing : null;
    const next = {
      ...bare,
      ...(heldNow >= 0 ? { maxHeldRungIndex: heldNow, maxHeldRungCareer: member.careerRole || null } : {}),
      hangar: hangarOf(member).filter((entry) => entry.hullID !== hull.hullID),
      activeHullID: member.activeHullID === hull.hullID ? null : (member.activeHullID || null),
      lossCount: toPositiveInt(member.lossCount, 0) + 1,
      // a replacement order waits for the pod to get home.
      shipOrder: keptOrder,
      lastLoss: {
        atMs: nowMs,
        typeID: hull.typeID,
        name: hull.name,
        source: hull.source,
        solarSystemID: lostIn,
        key: details.key ? String(details.key) : null,
        hullItemID: toPositiveInt(hull.itemID, 0) || null,
      },
      movement: {
        kind: MEMBER_STATE_PODDED,
        fromStationID: null,
        fromSystemID: lostIn,
        toStationID: target.stationID,
        toSystemID: target.solarSystemID,
        startedAtMs: nowMs,
        arrivesAtMs: nowMs + POD_RETURN_MS,
      },
      updatedAtMs: nowMs,
    };
    const saved = save(next);
    if (!saved.success) return saved;
    if (queuedRelocation(member)) releaseRelocation(member); // (P2-4): the pod flies instead
    publish(next);
    return { success: true, data: { member: next, hull } };
  }

  // ---- description ----

  // the step the member's active career hull is on (flown, as
  // against trained), null with no hull. Same ranking as wantedOrder.
  function flyingRungID(member) {
    const hull = activeHull(member);
    if (!hull || hull.branchID) return null;
    const rank = hullRank(member, hull);
    const ladder = ladders.getLadder(member.careerRole, member.corporationID);
    // with several fits a step, the hull's own fit's rung.
    const rung = ladder.find((entry) => entry.rungID === hull.rungID && entry.hullTypeID === hull.typeID && entry.index === rank) ||
      ladder.find((entry) => entry.index === rank);
    return rung ? rung.rungID : null;
  }

  // how the member gets to a step: "upgrade" (a new hull),
  // "refit" (a new fit on a hull it owns) or "restep" (the same fit).
  function wayTo(member, rung) {
    // a Hauler pilot never moves up its occupation's ladder in a ship.
    if (ownShipsBranchOf(member)) return null;
    if (!rung) return null;
    const ranked = careerHulls(member).map((hull) => ({ hull, rank: hullRank(member, hull) }));
    return stepUp(member, ranked, rung).kind;
  }

  // The member's second-ship branches (Salvager for logistics): each step with
  // whether its skills are trained, and the step of the hull it owns.
  // a Hauler pilot's branch has one ship per fit of a step; it
  // also lists the ships of the step it owns ships of and of the step above,
  // each owned or why not yet.
  function describeBranches(member, skills) {
    return branchIDsOf(member, skills).map((branchID) => {
      const word = ladders.branchWord ? ladders.branchWord(branchID) : branchID;
      if (hasVariants(branchID)) return describeVariantBranch(member, skills, branchID, word);
      const rungs = ladders.getBranchLadder(branchID, member.corporationID);
      const ownedIndex = Math.max(-1, ...branchHulls(member, branchID).map((hull) => {
        const own = rungs.find((rung) => rung.rungID === hull.rungID && rung.hullTypeID === hull.typeID) ||
          rungs.find((rung) => rung.hullTypeID === hull.typeID);
        return own ? own.index : -1;
      }));
      const owned = rungs.find((rung) => rung.index === ownedIndex) || null;
      return {
        branchID,
        word,
        ladder: rungs.map((rung) => ({ ...training.summarizeRung(rung), met: training.requirementsMet(skills, rung.requirements) })),
        ownedRungID: owned ? owned.rungID : null,
      };
    });
  }

  function describeVariantBranch(member, skills, branchID, word) {
    const rungs = ladders.getBranchLadder(branchID, member.corporationID) || [];
    const ladder = rungs.filter((rung) => rung.hullTypeID);
    const groups = stepsOf(rungs);
    const hulls = branchHulls(member, branchID);
    const ownedGroup = [...stepsOf(ladder)].reverse().find((group) => coverage(hulls, group.rungs, ladder).size > 0) || null;
    const ownedStep = ownedGroup ? groups.find((group) => group.step === ownedGroup.step) || ownedGroup : null;
    const shown = stepsOf(ladder).filter((group) => (ownedGroup
      ? group.step === ownedGroup.step || group.step === ownedGroup.step + 1
      : group.step === 1));
    // only one variant is ordered at a time, from the highest open step.
    const wanted = wantedVariantShip(member, skills, branchID);
    const wantedRungID = wanted.kind ? wanted.rung.rungID : null;
    const wantedGroup = wantedRungID ? stepsOf(ladder).find((group) => group.rungs.some((rung) => rung.rungID === wantedRungID)) : null;
    // Why a variant not owned is not here yet: what blocks it, else ordered
    // now, ordered after the one of its step that is, or a higher step is open.
    const waitReason = (rung, step) => {
      const blocked = variantBlocked(member, rung, skills);
      if (blocked) return blocked.reason;
      if (rung.rungID === wantedRungID) return "WANTED";
      return wantedGroup && step === wantedGroup.step ? "QUEUED" : "PASSED";
    };
    return {
      branchID,
      variants: true,
      word,
      // One entry per step for the ladder glyph.
      ladder: groups.map((group) => {
        const first = training.summarizeRung(group.rungs[0]);
        return {
          ...first,
          label: `${word} ${group.step}`,
          hullName: group.rungs.map((rung) => rung.hullName).filter(Boolean).join(" / ") || null,
          closed: group.rungs.every((rung) => rung.closed) ? first.closed : null,
          met: group.rungs.some((rung) => training.requirementsMet(skills, rung.requirements)),
        };
      }),
      ownedRungID: ownedStep ? ownedStep.rungs[0].rungID : null,
      // The ships of the step it owns ships of and of the step above: owned, or why not yet.
      ships: shown.flatMap((group) => {
        const owned = coverage(hulls, group.rungs, ladder);
        return group.rungs.map((rung) => ({
          rungID: rung.rungID,
          step: group.step,
          hullName: rung.hullName || null,
          owned: owned.has(rung.rungID),
          reason: owned.has(rung.rungID) ? null : waitReason(rung, group.step),
        }));
      }),
    };
  }

  // What nextShip says with no open order: the order the member will place
  // (reviewShip, when it docks at home and at each settled window), or why it
  // needs none.
  function describeNext(wanted) {
    if (!wanted) return null;
    if (wanted.kind) {
      return {
        reason: wanted.kind === "restep" ? "RESTEP" : "WANTED",
        kind: wanted.kind,
        ...describeRung(wanted.rung),
        ...(wanted.rung.branchID ? { branchID: wanted.rung.branchID } : {}),
      };
    }
    return { reason: wanted.reason || null, ...(wanted.next || {}) };
  }

  function describe(member, nowMs = now()) {
    const hull = activeHull(member);
    const movement = member.movement || null;
    const order = member.shipOrder || null;
    const wanted = !order && stateOf(member) === MEMBER_STATE_DOCKED ? wantedOrder(member, nowMs) : null;
    // Corp economy step 3b: the backup ship, marked in the hangar list.
    const backup = backupHullOf(member);
    let status = null;
    if (order) {
      try {
        status = orderStatus(member) || null;
      } catch (_) {
        status = null;
      }
    }
    return {
      state: stateOf(member),
      homeStationID: toPositiveInt(member.homeStationID, 0) || null,
      homeSystemID: toPositiveInt(member.homeSystemID, 0) || null,
      movement: movement
        ? {
          kind: movement.kind,
          toStationID: movement.toStationID || null,
          toSystemID: movement.toSystemID || null,
          fromSystemID: movement.fromSystemID || null,
          arrivesInSeconds: Math.max(0, Math.ceil((Number(movement.arrivesAtMs) - nowMs) / 1000)),
        }
        : null,
      ship: hull ? { hullID: hull.hullID, typeID: hull.typeID, name: hull.name, source: hull.source } : null,
      hangar: hangarOf(member).map((entry) => ({
        hullID: entry.hullID,
        typeID: entry.typeID,
        name: entry.name,
        source: entry.source,
        active: entry.hullID === member.activeHullID,
        ...(backup && entry.hullID === backup.hullID ? { backup: true } : {}),
        itemID: entry.itemID || null,
        ...(entry.branchID ? { branchID: entry.branchID, rungID: entry.rungID || null } : {}),
      })),
      // the member's open ship order and what the planner says
      // of it; with no order, why it needs none (nextShip).
      shipOrder: order
        ? {
          kind: order.kind,
          typeID: order.hullTypeID,
          name: order.hullName,
          ...(order.branchID ? { branchID: order.branchID } : {}),
          placedAtMs: order.placedAtMs || null,
          ready: Boolean(status && status.ready),
          status: (status && status.status) || null,
          reason: (status && status.reason) || null,
        }
        : null,
      nextShip: describeNext(wanted),
      flyingRungID: flyingRungID(member),
      branches: describeBranches(member, projectSkills(member, nowMs)),
      lossCount: toPositiveInt(member.lossCount, 0),
      lastLoss: member.lastLoss || null,
    };
  }

  // makes a hull of the member's hangar its active ship (null:
  // the best one it can fly). expectedHullID, when given, must be the active
  // ship now, else nothing changes (a courier restores only the ship it set).
  function setActiveHull(characterID, hullID, expectedHullID) {
    const member = store.getMember(toPositiveInt(characterID, 0));
    if (!member || member.state !== "active") return refusal("PLAYER_CORP_MEMBER_NOT_FOUND");
    if (expectedHullID !== undefined && (member.activeHullID || null) !== (expectedHullID || null)) {
      return { success: true, data: { member, changed: false } };
    }
    if (hullID && !hangarOf(member).some((hull) => hull.hullID === hullID)) return refusal("PLAYER_CORP_MEMBER_NO_SHIP");
    const nowMs = now();
    const target = hullID || (bestFlyableHull(member, projectSkills(member, nowMs)) || {}).hullID || null;
    if (target === (member.activeHullID || null)) return { success: true, data: { member, changed: false } };
    const next = { ...member, activeHullID: target, updatedAtMs: nowMs };
    const saved = save(next);
    if (!saved.success) return saved;
    publish(next);
    return { success: true, data: { member: next, changed: true } };
  }

  // Center hauls: a Hauler pilot that flew a delivery now lives at the
  // station it delivered to. The member's base moves, the hulls standing at
  // its old station follow (a hull a haul still flies is carried by the
  // explicit hullID), and a pilot that is not docked stays where it is.
  function relocate(characterID, stationID, solarSystemID, { hullID = null } = {}) {
    const member = store.getMember(toPositiveInt(characterID, 0));
    if (!member || member.state !== "active") return refusal("PLAYER_CORP_MEMBER_NOT_FOUND");
    const target = toPositiveInt(stationID, 0);
    if (!target) return refusal("PLAYER_CORP_STATION_REQUIRED");
    if (stateOf(member) !== MEMBER_STATE_DOCKED) return refusal("PLAYER_CORP_MEMBER_TRAVELLING");
    const from = toPositiveInt(member.homeStationID, 0);
    let next = member;
    if (from !== target || member.pickup) {
      // A delivery ends any pickup trip: the hauler now lives where it landed.
      const { pickup: _pickup, ...rest } = member;
      next = {
        ...rest,
        homeStationID: target,
        homeSystemID: toPositiveInt(solarSystemID, 0) || member.homeSystemID || null,
        updatedAtMs: now(),
      };
      const saved = save(next);
      if (!saved.success) return saved;
      if (member.pickup) releaseKit(member); // once the row no longer says so
      publish(next);
    }
    carryIssuedHulls(next, target, { fromStationID: from });
    const boarded = hullID ? hangarOf(next).find((hull) => hull.hullID === hullID) : null;
    if (boarded && isRealShip(boarded) && hullStation(boarded) !== target) moveHull(next, boarded, target);
    return { success: true, data: { member: next } };
  }

  // ---- ship kits on the work queue (work queue phase 2, P2-3) ----

  // Why a member's ship order cannot be handed out now, or null when it can:
  // an open order whose kit the planner calls ready (for this hull), whole at
  // one office (Q17: kitAvailable true), no pickup trip or work trip running,
  // not in the cool-down after a trip gave up, and kits can be taken at all.
  function kitWaiting(member, nowMs) {
    const order = member && member.shipOrder;
    if (!member || member.state !== "active" || !order) return "its ship order is closed";
    if (member.pickup) return "its pickup trip is under way";
    if (workTripOf(member)) return "it is on a work trip";
    if (!takeKit || !canTakeKits()) return "ship kits cannot be taken now";
    if (inPickupCooldown(member, nowMs)) return "its pickup trip gave up lately; it is tried again after a pause";
    const status = orderStatus(member);
    if (!status || !status.ready) return "its kit is not ready";
    if (status.hullTypeID && toPositiveInt(status.hullTypeID, 0) !== toPositiveInt(order.hullTypeID, 0)) return "its kit is not ready";
    if (kitAvailable(member, order) !== true) return "its kit is not whole at one office";
    return null;
  }

  // Whether the member's open order is still the one the queue order was made for.
  function sameKit(member, payload) {
    const order = member && member.shipOrder;
    if (!order || !payload) return false;
    return String(order.kind || "") === String(payload.kind || "") &&
      toPositiveInt(order.hullTypeID, 0) === toPositiveInt(payload.hullTypeID, 0) &&
      String(order.hullID || "") === String(payload.hullID || "");
  }

  // Why the queue cannot hand this order to its member now, or null.
  function kitBlocked(member, payload, nowMs) {
    try {
      return kitWaiting(member, nowMs) || (sameKit(member, payload) ? null : "its ship order changed");
    } catch (error) {
      return `its ship order cannot be read: ${error.message}`;
    }
  }

  // The work queue priority of a kit: the planner's mapping for ship work
  // (lib/jobs/industryWorker priorityOf, Q13): a member with no ship it can
  // fly urgent; a replacement with a hull left, a first ship or a refit high;
  // an upgrade or a second ship high +1 h.
  function kitPriorityOf(member, order) {
    const priorityOf = typeof deps.priorityOf === "function" ? deps.priorityOf : require("./jobs/industryWorker").priorityOf;
    const grounded = !bestFlyableHull(member, projectSkills(member, now()));
    return priorityOf({ source: "ship", orderKind: order.kind, grounded });
  }

  function memberName(member) {
    return String((member.pilot && member.pilot.characterName) || member.name || `Member ${member.characterID}`);
  }

  // The producer: one `kit:<characterID>` order per member whose kit can be
  // handed out now (kitWaiting). Never throws.
  function rearmWork(member) {
    if (!rearmStatus || !rearmIssuedHull || !member || member.state !== "active" || member.shipOrder || member.pickup ||
        workTripOf(member) || stateOf(member) !== MEMBER_STATE_DOCKED || holdsOther(member) || !canTakeKits()) return null;
    const hull = activeHull(member);
    if (!hull || hull.source !== HULL_SOURCE_ISSUED || !hull.itemID || isBusy(member, hull)) return null;
    const status = rearmStatus(member, hull);
    if (status?.pending) return { hull, needed: true, ready: true, pending: true };
    return status?.success && status.data?.needed ? { hull, ...status.data } : null;
  }

  function kitOrders(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return [];
    const nowMs = now();
    const out = [];
    let members = [];
    try {
      members = store.listMembers({ corporationID: corpID }) || [];
    } catch (error) {
      if (log) log.warn(`[PlayerCorpMembers] corp=${corpID} kit orders not listed: ${error.message}`);
      return [];
    }
    for (const member of members) {
      try {
        if (!member.shipOrder) {
          const rearm = rearmWork(member);
          if (rearm) out.push({ orderID: kitRef(member.characterID), type: "kit", label: `Rearm ${memberName(member)}`,
            priority: "high", reason: "its approved ship needs ammunition", needs: { onlyMemberID: member.characterID },
            payload: { characterID: member.characterID, kind: "rearm", hullID: rearm.hull.hullID, itemID: rearm.hull.itemID } });
          continue;
        }
        if (kitWaiting(member, nowMs)) continue;
        const order = member.shipOrder;
        const characterID = toPositiveInt(member.characterID, 0);
        const { priority, reason, headStartAdjustMin } = kitPriorityOf(member, order);
        out.push({
          orderID: kitRef(characterID),
          type: "kit",
          label: `${order.hullName || hullName(order.hullTypeID)} for ${memberName(member)}`,
          priority,
          reason,
          ...(headStartAdjustMin ? { headStartAdjustMin } : {}),
          needs: { onlyMemberID: characterID },
          payload: { characterID, kind: order.kind, hullTypeID: toPositiveInt(order.hullTypeID, 0), ...(order.hullID ? { hullID: order.hullID } : {}) },
        });
      } catch (error) {
        if (log) log.warn(`[PlayerCorpMembers] kit order of ${member && member.characterID} not listed: ${error.message}`);
      }
    }
    return out;
  }

  function kitMemberID(order, member) {
    return toPositiveInt(order && order.payload && order.payload.characterID, 0) || toPositiveInt(member && (member.memberID || member.characterID), 0);
  }

  // The consumer's fit: docked at the hub (the office holding the kit) -> cost
  // 0, an instant take; docked elsewhere -> cost 1, a pickup trip. Re-reads
  // the member and its order (never trusts the payload).
  function kitFit(corporationID, order, member) {
    const row = store.getMember(kitMemberID(order, member));
    if (order?.payload?.kind === "rearm") {
      const rearm = rearmWork(row);
      return rearm?.ready && rearm.hull.hullID === order.payload.hullID && rearm.hull.itemID === order.payload.itemID
        ? { cost: 0, data: { at: "hub" } } : { blocked: rearm?.missing?.length
          ? `${rearm.missing.reduce((sum, line) => sum + line.quantity, 0)} ammunition rounds missing from stock`
          : "its rearm changed, cannot fit, or its ship is busy", closeness: 0 };
    }
    const why = kitBlocked(row, order && order.payload, now());
    if (why) return { blocked: why, closeness: 0 };
    if (stateOf(row) !== MEMBER_STATE_DOCKED) return { blocked: "its member is travelling", closeness: 1 };
    if (atPickupHub(row)) return { cost: 0, data: { at: "hub" } };
    if (!pickupOf(row)) return { blocked: "its pickup trip cannot start", closeness: 1 };
    return { cost: 1, data: { at: "trip" } };
  }

  // The ledger hold the dispatcher takes: the trip's own ref (the ledger
  // source reports it while the trip runs).
  function kitHold(corporationID, order, member, data = {}) {
    return { kind: "kit", ref: kitRef(kitMemberID(order, member)), label: data && data.at === "hub" ? "Ship kit" : "Ship pickup trip" };
  }

  // The consumer's start. At the hub: take and fit the kit (as a review did
  // without a queue) and let the hold go at once. Away: start the pickup trip,
  // which keeps the hold until the order closes or the trip gives up.
  async function kitStart(corporationID, order, member) {
    const characterID = kitMemberID(order, member);
    if (reviewsInFlight.has(characterID)) return refusal("PLAYER_CORP_SHIP_REVIEW_IN_FLIGHT");
    reviewsInFlight.add(characterID);
    try {
      return await runKitStart(characterID, order);
    } finally {
      reviewsInFlight.delete(characterID);
    }
  }

  async function runKitStart(characterID, order) {
    const row = store.getMember(characterID);
    if (order?.payload?.kind === "rearm") {
      const fit = kitFit(row?.corporationID, order, row);
      if (fit.blocked) return refusal("PLAYER_CORP_REARM_NOT_READY", { why: fit.blocked });
      const hull = activeHull(row);
      const result = rearmIssuedHull(row, hull);
      // Keep the existing kit ledger hold while the inventory owner owes its
      // acknowledgment. finished() retries that same saved plan, not a new draw.
      if (result?.success || result?.pending) return { success: true, ref: kitRef(characterID), data: { rearm: result } };
      releaseKit(row);
      return result;
    }
    const nowMs = now();
    const why = kitBlocked(row, order && order.payload, nowMs);
    if (why) return refusal("PLAYER_CORP_KIT_NOT_READY", { why });
    if (stateOf(row) !== MEMBER_STATE_DOCKED) return refusal("PLAYER_CORP_MEMBER_TRAVELLING");
    if (atPickupHub(row)) {
      const shipOrder = row.shipOrder;
      let fitted = null;
      try {
        // Corp economy step 3a: a take that already ended is finished, not taken again.
        if (finishingOrder(row)) {
          const finished = await finishTaken(characterID, row, nowMs);
          // Waiting at the debt cap: its pickup is settled and the queue's work is done; a docked review charges it later.
          if (finished && finished.waiting) return { success: true, ref: kitRef(characterID), data: { member: finished.member, waiting: finished.waiting } };
          fitted = finished && finished.result ? finished.result : refusal("PLAYER_CORP_KIT_NOT_READY", { why: "its taken ship is gone" });
          return fitted.success === true ? { success: true, ref: kitRef(characterID), data: fitted.data } : fitted;
        }
        const { taken, order: takenOrder } = await takeOrderKit(characterID, row, shipOrder);
        if (!taken || taken.success !== true) {
          if (log) log.warn(`[PlayerCorpMembers] ${characterID} could not take its ${shipOrder.hullName}: ${taken && taken.errorMsg}`);
          return refusal((taken && taken.errorMsg) || "PLAYER_CORP_KIT_NOT_TAKEN");
        }
        fitted = await fitTaken(characterID, takenOrder, taken.data, nowMs);
        if (fitted && fitted.success && fitted.data && fitted.data.member) {
          fitted.data.member = settlePickup(characterID, fitted.data.member, nowMs);
        }
      } finally {
        releaseKit(row); // instant work: the hold goes at once
      }
      if (!fitted || fitted.success !== true) return fitted || refusal("PLAYER_CORP_KIT_NOT_FITTED");
      return { success: true, ref: kitRef(characterID), data: fitted.data };
    }
    const next = followHome(row, toPositiveInt(row.corporationID, 0), nowMs, { startTrip: true });
    if (!next || !next.pickup) return refusal("PLAYER_CORP_PICKUP_NOT_STARTED");
    const saved = save(next);
    if (!saved.success) return saved;
    publish(next);
    return { success: true, ref: kitRef(characterID), data: { member: next } };
  }

  // The consumer's finished: the kit was taken (the order closed), or the
  // pickup trip is over (landed with the ship, or gave up); a member gone or
  // inactive too.
  function kitFinished(corporationID, order) {
    try {
      const row = store.getMember(kitMemberID(order, null));
      if (!row || row.state !== "active") return true;
      if (order?.payload?.kind === "rearm") {
        const hull = hangarOf(row).find(hull => hull.hullID === order.payload.hullID && hull.itemID === order.payload.itemID);
        if (!hull) return true;
        const status = rearmStatus(row, hull);
        if (status?.success && !status.data?.needed) return true;
        if (row.activeHullID !== hull.hullID) {
          if (!status?.pending && !status?.data?.pending) return true;
          return rearmIssuedHull(row, hull)?.success === true;
        }
        const work = rearmWork(row);
        if (!work) return false;
        const result = rearmIssuedHull(row, hull);
        return result?.success === true || result?.pending !== true;
      }
      return !row.pickup;
    } catch (_) {
      return false;
    }
  }

  // the members on a pickup trip, for the ledger's reconcile.
  function activeTrips(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    return store.listMembers({ corporationID: corpID })
      .filter((member) => {
        if (member.state !== "active") return false;
        if (member.pickup) return true;
        return Boolean(rearmStatus && hangarOf(member).some(hull => {
          if (hull.source !== HULL_SOURCE_ISSUED || !hull.itemID) return false;
          const status = rearmStatus(member, hull, { pendingOnly: true });
          return status?.pending === true || status?.data?.pending === true;
        }));
      })
      .map((member) => ({ memberID: toPositiveInt(member.characterID, 0), kind: "kit", ref: kitRef(member.characterID), label: "Ship pickup trip" }));
  }
  if (ledger && typeof ledger.registerSource === "function") ledger.registerSource("shipPickups", activeTrips, ["kit"]);

  // ---- relocations on the work queue (work queue phase 2, P2-4) ----

  // A station's name for the queue's words.
  function stationWords(stationID) {
    let name = null;
    try {
      name = stationNameOf(stationID);
    } catch (_) {
      name = null;
    }
    return String(name || `station ${stationID}`);
  }

  // Where a member should move to now, or why it should not: docked at a
  // base of its own, not on a pickup or work trip, and its base (baseOf)
  // elsewhere. -> { target } | { why }.
  function relocationOf(member) {
    if (!member || member.state !== "active") return { why: "its member left" };
    if (stateOf(member) !== MEMBER_STATE_DOCKED) return { why: "its member is travelling" };
    if (member.pickup) return { why: "its member is on a pickup trip" };
    if (workTripOf(member)) return { why: "its member is on a work trip" };
    const here = toPositiveInt(member.homeStationID, 0);
    if (!here) return { why: "its member has no base yet" };
    // The base followHome would fly it to (its operation center, else the HQ).
    const base = baseOf(member) || home.resolve(toPositiveInt(member.corporationID, 0));
    const stationID = toPositiveInt(base && base.stationID, 0);
    if (!stationID) return { why: "its member's base is not known" };
    if (stationID === here) return { why: "its member already lives at its base" };
    return { target: { stationID, solarSystemID: toPositiveInt(base.solarSystemID, 0) || null } };
  }

  // The producer: one `relocate:<characterID>` order per docked member whose
  // base moved (relocationOf), priority normal (Q14). Never throws.
  function relocationOrders(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return [];
    let members = [];
    try {
      members = store.listMembers({ corporationID: corpID }) || [];
    } catch (error) {
      if (log) log.warn(`[PlayerCorpMembers] corp=${corpID} relocation orders not listed: ${error.message}`);
      return [];
    }
    const out = [];
    for (const member of members) {
      try {
        const { target } = relocationOf(member);
        if (!target) continue;
        const characterID = toPositiveInt(member.characterID, 0);
        const where = stationWords(target.stationID);
        out.push({
          orderID: relocateRef(characterID),
          type: "relocate",
          label: `${memberName(member)} to ${where}`,
          priority: "normal",
          reason: `its base moved to ${where}`,
          needs: { onlyMemberID: characterID },
          payload: { characterID, stationID: target.stationID },
        });
      } catch (error) {
        if (log) log.warn(`[PlayerCorpMembers] relocation order of ${member && member.characterID} not listed: ${error.message}`);
      }
    }
    return out;
  }

  // The consumer's fit: the member (re-read, never the payload) still has to
  // move. Cost 0: the order names its member.
  function relocationFit(corporationID, order, member) {
    const row = store.getMember(kitMemberID(order, member));
    const { why } = relocationOf(row);
    if (why) return { blocked: why, closeness: 0 };
    return { cost: 0 };
  }

  // The ledger hold the dispatcher takes (the ref the ledger source reports).
  function relocationHold(corporationID, order, member) {
    const characterID = kitMemberID(order, member);
    const { target } = relocationOf(store.getMember(characterID));
    return { kind: "relocate", ref: relocateRef(characterID), label: target ? `Relocation to ${stationWords(target.stationID)}` : "Relocation" };
  }

  // The consumer's start: the member sets off for its base now (base read
  // again), marked as the queue's; the dispatcher's hold lasts until it lands.
  function relocationStart(corporationID, order, member) {
    const characterID = kitMemberID(order, member);
    const { target, why } = relocationOf(store.getMember(characterID));
    if (!target) return refusal("PLAYER_CORP_RELOCATION_NOT_NEEDED", { why });
    const moved = startMove(characterID, target, { relocate: true });
    if (!moved || moved.success !== true) return moved || refusal("PLAYER_CORP_RELOCATION_NOT_STARTED");
    if (!queuedRelocation(moved.data.member)) return refusal("PLAYER_CORP_RELOCATION_NOT_STARTED");
    if (log && typeof log.info === "function") {
      log.info(`[PlayerCorpMembers] member ${characterID} relocates to ${stationWords(target.stationID)}`);
    }
    return { success: true, ref: relocateRef(characterID), data: { member: moved.data.member, arrivesAtMs: moved.data.arrivesAtMs } };
  }

  // The consumer's finished: the member landed (or left, or its pod flies
  // instead): no relocation of the queue's on its row.
  function relocationFinished(corporationID, order) {
    try {
      const row = store.getMember(kitMemberID(order, null));
      if (!row || row.state !== "active") return true;
      return !queuedRelocation(row);
    } catch (_) {
      return false;
    }
  }

  // the members flying a relocation the queue started, for the
  // ledger's reconcile (a restart mid-flight keeps the hold until it lands).
  function activeRelocations(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    return store.listMembers({ corporationID: corpID })
      .filter((member) => member.state === "active" && queuedRelocation(member) && !member.pickup && !workTripOf(member))
      .map((member) => ({ memberID: toPositiveInt(member.characterID, 0), kind: "relocate", ref: relocateRef(member.characterID), label: `Relocation to ${stationWords(member.movement.toStationID)}` }));
  }
  if (ledger && typeof ledger.registerSource === "function") ledger.registerSource("relocations", activeRelocations, ["relocate"]);

  // Whether the member's hangar holds a hull it can fly now.
  function hasFlyableHull(member) {
    return Boolean(bestFlyableHull(member, projectSkills(member, now())));
  }

  return Object.freeze({
    activeHull,
    activeRelocations,
    activeTrips,
    describe,
    followHome,
    hasFlyableHull,
    kitFinished,
    kitFit,
    kitHold,
    kitOrders,
    kitStart,
    pickupOf,
    processDue,
    recordLoss,
    // The member wallet cap: refreshWalletCap(characterID) works the saved one out
    // again when due; walletCap(member, corpID, nowMs) works one out (heavy, unsaved).
    refreshWalletCap: walletCaps.update,
    relocate,
    relocationFinished,
    relocationFit,
    relocationHold,
    relocationOrders,
    relocationStart,
    returnAllIssuedHulls,
    returnShips,
    reviewShip,
    setActiveHull,
    startMove,
    stateOf,
    stop,
    track,
    walletCap: walletCaps.walletCap,
    wantedOrder,
    wayTo,
    withStartingHulls,
  });
}

// dynamicCorp (P2-3): registers the `kit` consumer on a work queue (no roles:
// each order names its member) and returns the producer for the corp pass
// ({ tick(corpID) } publishing kits.kitOrders). kits: the member ships, or
// the member service, with kitOrders, kitFit, kitHold, kitStart, kitFinished.
const KIT_PRODUCER = "kits";
function registerKitWork(queue, kits) {
  queue.consumer({
    type: "kit",
    roles: [],
    kind: "kit",
    fit: (corporationID, order, member) => kits.kitFit(corporationID, order, member),
    hold: (corporationID, order, member, data) => kits.kitHold(corporationID, order, member, data),
    start: (corporationID, order, member, data) => kits.kitStart(corporationID, order, member, data),
    finished: (corporationID, order) => kits.kitFinished(corporationID, order),
  });
  return Object.freeze({
    tick: (corporationID) => queue.publish(corporationID, KIT_PRODUCER, kits.kitOrders(corporationID)),
  });
}

// dynamicCorp (P2-4): registers the `relocate` consumer on a work queue (no
// roles: each order names its member) and returns the producer for the corp
// pass ({ tick(corpID) } publishing moves.relocationOrders). moves: the member
// ships, or the member service, with relocationOrders, relocationFit,
// relocationHold, relocationStart, relocationFinished.
const RELOCATION_PRODUCER = "relocations";
function registerRelocationWork(queue, moves) {
  queue.consumer({
    type: "relocate",
    roles: [],
    kind: "relocate",
    fit: (corporationID, order, member) => moves.relocationFit(corporationID, order, member),
    hold: (corporationID, order, member, data) => moves.relocationHold(corporationID, order, member, data),
    start: (corporationID, order, member, data) => moves.relocationStart(corporationID, order, member, data),
    finished: (corporationID, order) => moves.relocationFinished(corporationID, order),
  });
  return Object.freeze({
    tick: (corporationID) => queue.publish(corporationID, RELOCATION_PRODUCER, moves.relocationOrders(corporationID)),
  });
}

module.exports = {
  HULL_SOURCE_BROUGHT,
  HULL_SOURCE_CORP,
  HULL_SOURCE_ISSUED,
  HULL_SOURCE_PURCHASED,
  HULL_SOURCE_STARTER,
  MEMBER_STATE_DOCKED,
  MEMBER_STATE_PODDED,
  MEMBER_STATE_RELOCATING,
  PICKUP_HUB_WAIT_LIMIT_MS,
  POD_RETURN_MS,
  SHIP_ORDER_KINDS,
  RELOCATION_WINDOWS,
  WINDOW_MS,
  createMemberShips,
  registerKitWork,
  registerRelocationWork,
};
