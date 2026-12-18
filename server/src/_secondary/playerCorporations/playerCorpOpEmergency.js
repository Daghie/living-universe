"use strict";

// LANE D (item 87) - EMERGENCY draft (design r3 §3a, A4) and its op-end resume.
//
// The CEO's op page issues ONE emergency draft per op, for the whole fleet
// (roles []) or one fleet role: `op.emergencyDraft = { issuedAtMs, roles[] }`
// on the existing op row (no new row group). It cannot be undone except by op
// end/cancel.
//
// At issue, for each drafted attendee:
//   - its hold is the op's OWN hold (ref "op:<opID>", kind "op"; never a
//     second ref, which career admission and the op release both refuse):
//     without career admission it cuts NOW; with it (simulation.holdOf)
//     admission owns the hold and the draft writes none,
//   - the current task is dropped and the flight retargets to the rally on the
//     legal route: flights.divert(char, "corp_op:<opID>",
//     { kind:"station", itemID: <rally station> }, now) - lane A's frozen
//     interface, the same responder path as a help call (§3b); a member with
//     no flight yet (docked) has nothing to retarget,
//   - a hauler's trip is recorded on the op row (playerCorpOpCargo.js); its
//     cargo is dropped only when the hauler DOCKS at the rally station, never
//     at issue (BC2(i)); no contract is booked, cancelled or paid by the draft.
//
// At op end/cancel (the ops section calls end() before the row goes):
//   - every drafted flight is diverted to its SAVED INTENT target on the same
//     corps work owner (BC3: never returnHome, which goes to j.home), and its
//     op claim is cleared,
//   - every cargo park is resumed under the trip's own delivery code (BC2: the
//     courier's deliver move works from anywhere; a center haul unloads from
//     the rally office recorded as fromOfficeID); while a park is not delivered
//     the op row is kept (the caller must not delete it), so a restart/cancel
//     resumes it.
//
// Wings: lane D2's playerCorpWings.js exposes breakForOp(ids, {opID}); this
// module breaks the drafted members out of their wings in ONE call before it
// retargets them, so a draft never drags a whole wing to the rally.

// Mirrors playerCorpOps.FLEET_ROLES (no require: playerCorpOps requires this
// module); the test asserts the two lists are equal.
const FLEET_ROLES = Object.freeze(["miner", "hauler", "dps", "logi", "tackle", "scout"]);
const FLEET_ROLE_BY_CAREER = Object.freeze({
  miner: "miner",
  hauler: "hauler",
  industrialist: "hauler",
  combat: "dps",
  logistics: "logi",
  explorer: "scout",
});
const CALLED_STATUSES = new Set(["rallying", "running", "returning"]);
const OFF_OP_STATES = new Set(["home", "left", "lost"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function refusal(errorMsg, data) {
  return { success: false, errorMsg, ...(data ? { data } : {}) };
}

function roleOf(attendee) {
  const fleetRole = String(attendee && attendee.fleetRole || "");
  if (fleetRole) return fleetRole;
  return FLEET_ROLE_BY_CAREER[String(attendee && attendee.careerRole || "")] || "";
}

function createOpEmergency(deps = {}) {
  const flights = deps.flights || null;
  const simulation = deps.simulation || null;
  const cargo = deps.cargo || null;
  const checkpoint = typeof deps.checkpoint === "function" ? deps.checkpoint : null;
  const rallyStationOf = typeof deps.rallyStationOf === "function" ? deps.rallyStationOf : () => 0;
  const tripOf = typeof deps.tripOf === "function" ? deps.tripOf : () => null;
  // BC3 (lane A frozen interface): the op claim lives on the flight; the journey
  // owner stays the member's corp work owner (one id per member). Docked members
  // are assigned, flying members are diverted; op end diverts to the saved intent
  // target, never returnHome (that goes to j.home).
  const ownerOf = typeof deps.ownerOf === "function" ? deps.ownerOf : () => null;
  const retarget = typeof deps.retarget === "function" ? deps.retarget : null;
  // Rally batch 2a (G2): a hauler carrying a trip drops it at its USUAL station, not the rally. usualStationOf
  // (attendee, op) -> { systemID, anchorID } | null; null keeps the rally as the drop (flights off, no real window).
  const usualStationOf = typeof deps.usualStationOf === "function" ? deps.usualStationOf : () => null;
  const resumeTargetOf = typeof deps.resumeTargetOf === "function" ? deps.resumeTargetOf : () => null;
  // Lane D2 wings: breakForOp(ids, {opID}) for the drafted members, once.
  const breakForOp = typeof deps.breakForOp === "function" ? deps.breakForOp : null;
  const breakWing = typeof deps.breakWing === "function" ? deps.breakWing : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;

  function draftRoles(op, wanted) {
    const roles = Array.isArray(wanted) ? wanted.map((role) => String(role || "").toLowerCase()).filter(Boolean) : [];
    if (!roles.length) return { roles: [] };
    const bad = roles.find((role) => !FLEET_ROLES.includes(role));
    return bad ? { error: refusal("PLAYER_CORP_OP_EMERGENCY_ROLE_INVALID", { role: bad }) } : { roles: [...new Set(roles)] };
  }

  function matchesRoles(attendee, roles) {
    if (!roles.length) return true;
    return roles.includes(roleOf(attendee));
  }

  function issue(opArg, request = {}) {
    if (!opArg || !opArg.opID) return refusal("PLAYER_CORP_OP_NOT_FOUND");
    if (!CALLED_STATUSES.has(String(opArg.status || ""))) return refusal("PLAYER_CORP_OP_EMERGENCY_STATUS");
    if (opArg.emergencyDraft) return refusal("PLAYER_CORP_OP_EMERGENCY_TAKEN");
    const picked = draftRoles(opArg, request.roles);
    if (picked.error) return picked.error;
    const atMs = Number(request.atMs) || now();
    const stationID = toPositiveInt(rallyStationOf(opArg), 0);
    if (!stationID) return refusal("PLAYER_CORP_OP_EMERGENCY_NO_RALLY");
    const destination = { kind: "station", itemID: stationID };
    const holdRef = () => `op:${opArg.opID}`;
    // Lane A v2 owner id: one corp work owner per member (corp_work:<char>).
    const ownerFor = (attendee, characterID) => ownerOf(attendee, opArg) || `corp_work:${characterID}`;
    let op = opArg;
    const drafted = [];
    const skipped = [];
    const notes = [];
    const candidates = [];
    for (const [key, attendee] of Object.entries(opArg.attendees || {})) {
      const characterID = toPositiveInt(attendee && attendee.characterID, 0) || toPositiveInt(key, 0);
      if (!characterID) continue;
      if (OFF_OP_STATES.has(String(attendee.state || ""))) continue;
      if (!matchesRoles(attendee, picked.roles)) continue;
      candidates.push({ characterID, attendee, role: roleOf(attendee) });
    }
    // D2: break the drafted members out of their wings first (one call).
    if (breakForOp && candidates.length) {
      try {
        const broken = breakForOp(candidates.map((entry) => entry.characterID), { opID: opArg.opID });
        if (broken && broken.success === false) notes.push(`wings: ${broken.errorMsg}`);
      } catch (error) {
        notes.push(`wings: ${error.message}`);
      }
    }
    for (const { characterID, attendee, role } of candidates) {
      // The op's own hold is "op:<opID>" (kind op): the career admission and the
      // op release only recognise that ref. With career admission wired
      // (simulation.holdOf) admission owns the hold and its accepted cut, so the
      // draft never writes one (it would replace the op hold and starve the
      // rally forever). Without it the draft cuts NOW under the op's own ref.
      if (simulation && typeof simulation.beginHold === "function" && typeof simulation.holdOf !== "function") {
        try {
          const begun = simulation.beginHold(characterID, holdRef(), atMs, "op");
          if (begun && begun.success === false) notes.push(`hold ${characterID}: ${begun.errorMsg}`);
        } catch (error) {
          notes.push(`hold ${characterID}: ${error.message}`);
        }
      }
      // G2: the trip is read first; a carried trip goes to the usual station (leg 1), the rally follows once dropped.
      const carried = role === "hauler" && cargo ? tripOf(attendee, opArg) : null;
      const usual = carried && carried.tripKey ? usualStationOf(attendee, opArg) : null;
      const legDestination = usual ? { kind: "station", itemID: toPositiveInt(usual.anchorID, 0) } : destination;
      // Retarget the flight to the rally on the real route (lane A divert).
      // A multi-member mover is a wing: D2's breakForOp must have broken it,
      // or diverting one member would drag the whole wing; skip and report it.
      const mover = flights && typeof flights.get === "function" ? flights.get(characterID) : null;
      const isWing = Boolean(mover && Array.isArray(mover.members) && mover.members.length > 1);
      if (isWing && !breakForOp) {
        skipped.push({ characterID, reason: "wing-not-broken" });
      } else if (mover) {
        let claimed = true;
        if (typeof flights.claimOp === "function") {
          try {
            const claim = flights.claimOp(characterID, opArg.opID);
            if (claim && claim.success === false) {
              claimed = false;
              notes.push(`claim ${characterID}: ${claim.errorMsg}`);
            }
          } catch (error) {
            claimed = false;
            notes.push(`claim ${characterID}: ${error.message}`);
          }
        }
        if (claimed) {
          try {
            const owner = ownerFor(attendee, characterID);
            let moved = null;
            if (retarget) {
              moved = retarget({ characterID, ownerID: owner, destination: legDestination, atMs, attendee, op: opArg, ...(usual ? { via: usual } : {}) });
            } else if (String(mover.phase || "") === "docked" && typeof flights.assign === "function") {
              moved = flights.assign(characterID, { ownerID: owner, destination: legDestination }, atMs);
            } else {
              moved = flights.divert(characterID, owner, legDestination, atMs);
            }
            if (moved && moved.success === false) notes.push(`flight ${characterID}: ${moved.errorMsg}`);
          } catch (error) {
            notes.push(`flight ${characterID}: ${error.message}`);
          }
        } else {
          skipped.push({ characterID, reason: "in-other-op" });
        }
      } else if (retarget) {
        // A docked member with no flight row yet: the caller's retarget creates
        // it (lane C's issueFlightRally ensure()s one) and sends it to the rally.
        try {
          const owner = ownerFor(attendee, characterID);
          const moved = retarget({ characterID, ownerID: owner, destination: legDestination, atMs, attendee, op: opArg, ...(usual ? { via: usual } : {}) });
          if (moved && moved.success === false) notes.push(`flight ${characterID}: ${moved.errorMsg}`);
        } catch (error) {
          notes.push(`flight ${characterID}: ${error.message}`);
        }
      } else {
        skipped.push({ characterID, reason: "no-flight" });
      }
      // BC2(i): the parking row is recorded now; the drop happens on docking,
      // never at issue (outbound/loading stages have nothing to drop).
      if (role === "hauler" && cargo) {
        const trip = carried || tripOf(attendee, opArg);
        if (trip && trip.tripKey) {
          const parked = cargo.park(op, characterID, { ...trip, stationID: usual ? toPositiveInt(usual.anchorID, 0) : stationID, atMs });
          if (parked.success) {
            op = parked.op;
          } else {
            notes.push(`cargo ${characterID}: ${parked.errorMsg}`);
          }
        }
      }
      drafted.push(characterID);
    }
    if (!drafted.length) return refusal("PLAYER_CORP_OP_EMERGENCY_EMPTY", { notes });
    op = {
      ...op,
      emergencyDraft: { issuedAtMs: atMs, roles: picked.roles, drafted },
      events: [...(Array.isArray(op.events) ? op.events : []),
        { atMs, text: `Emergency draft: ${drafted.length} pilot(s) to the rally${picked.roles.length ? ` (${picked.roles.join(", ")})` : ""}` }].slice(-30),
    };
    if (checkpoint) {
      const saved = checkpoint(op);
      if (saved && saved.success === false) return refusal("PLAYER_CORP_OP_WRITE_FAILED", { notes });
    }
    if (log) log.info(`[PlayerCorpOps] ${opArg.opID} emergency draft: ${drafted.length} drafted, ${skipped.length} docked, ${notes.length} note(s)`);
    return { success: true, data: { op, drafted, skipped, notes } };
  }

  // Op end/cancel: every drafted flight goes home and every parked cargo row is
  // picked up and delivered once. `done: false` means keep the op row.
  function end(opArg, request = {}) {
    if (!opArg || !opArg.opID) return refusal("PLAYER_CORP_OP_NOT_FOUND");
    if (!opArg.emergencyDraft) return { success: true, data: { op: opArg, drafted: [], pending: [], done: true } };
    const atMs = Number(request.atMs) || now();
    // Lane A v2 owner id: one corp work owner per member (corp_work:<char>).
    const ownerFor = (attendee, characterID) => ownerOf(attendee, opArg) || `corp_work:${characterID}`;
    let op = opArg;
    const drafted = Array.isArray(opArg.emergencyDraft.drafted) && opArg.emergencyDraft.drafted.length
      ? opArg.emergencyDraft.drafted.map((id) => toPositiveInt(id, 0)).filter(Boolean)
      : Object.values(opArg.attendees || {}).filter((attendee) => matchesRoles(attendee, Array.isArray(opArg.emergencyDraft.roles) ? opArg.emergencyDraft.roles : []))
        .map((attendee) => toPositiveInt(attendee && attendee.characterID, 0)).filter(Boolean);
    const errors = [];
    for (const characterID of drafted) {
      if (!flights) continue;
      const attendee = (opArg.attendees || {})[String(characterID)] || null;
      // BC3: op end diverts to the saved intent target (the pre-op task), NOT
      // returnHome (that goes to j.home). No saved target = stay docked.
      const target = resumeTargetOf(attendee, opArg);
      if (target && typeof flights.divert === "function") {
        try {
          const resumed = flights.divert(toPositiveInt(characterID, 0), ownerFor(attendee, characterID), target, atMs);
          if (resumed && resumed.success === false) errors.push(`flight ${characterID}: ${resumed.errorMsg}`);
        } catch (error) {
          errors.push(`flight ${characterID}: ${error.message}`);
        }
      }
      // BC3: release the op claim so another op may draft the flight again.
      if (typeof flights.clearOp === "function") {
        try {
          const cleared = flights.clearOp(toPositiveInt(characterID, 0));
          if (cleared && cleared.success === false) errors.push(`claim ${characterID}: ${cleared.errorMsg}`);
        } catch (error) {
          errors.push(`claim ${characterID}: ${error.message}`);
        }
      }
    }
    let pending = [];
    if (cargo) {
      const resumed = cargo.resume(op, atMs);
      op = resumed.op || op;
      pending = resumed.pending || [];
    }
    const done = pending.length === 0;
    op = { ...op, emergencyDraft: { ...opArg.emergencyDraft, ...(done ? { endedAtMs: atMs } : { resumeAtMs: atMs }) } };
    if (checkpoint) {
      const saved = checkpoint(op);
      if (saved && saved.success === false) return refusal("PLAYER_CORP_OP_WRITE_FAILED", { pending });
    }
    return { success: true, data: { op, drafted, pending, done, errors } };
  }

  // The flight layer calls this when a drafted hauler docks; the cargo drops
  // there (BC2(i)). Returns the cargo module's answer unchanged.
  function docked(op, characterID, docking = {}, atMs = now()) {
    if (!cargo || typeof cargo.onDocked !== "function") return { success: false, errorMsg: "OP_CARGO_UNWIRED", op };
    return cargo.onDocked(op, characterID, docking, atMs);
  }

  // The window payload: what the Operations page draws (no rows scanned).
  function describe(op) {
    const draft = op && op.emergencyDraft;
    return {
      issued: Boolean(draft),
      issuedAtMs: draft ? Number(draft.issuedAtMs) || 0 : 0,
      roles: draft && Array.isArray(draft.roles) ? [...draft.roles] : [],
      endedAtMs: draft ? Number(draft.endedAtMs) || 0 : 0,
      cargo: cargo ? cargo.summaryOf(op) : { total: 0, byState: {}, pending: 0 },
    };
  }

  return { issue, end, docked, describe, _testing: { roleOf, draftRoles, FLEET_ROLES } };
}

module.exports = { createOpEmergency, FLEET_ROLES, FLEET_ROLE_BY_CAREER };
