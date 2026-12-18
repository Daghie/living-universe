"use strict";

// LANE D2 (item 87, design CORP-PRESENCE-DESIGN-20261207.md r3 section 8a; owner
// ruled wings IN 17:33, nothing cut). Corp pilots fly in WINGS: up to four
// members of the same work role from the same center fly ONE multi-actor flight
// (one journey, one wing lead, shared duty site), the shape the faction
// mining/combat families already fly (flightFamilies/families/miner.js:1-38,
// shipsPerFlight 4).
//
// Built ON lane A's frozen foundation (work/87-lane-a fab7da4a2, interface v3,
// BC4): a wing is the foundation's multi-actor mover - `engine.formWing(leadID,
// memberIDs, at)` sets `members[]` with a per-member tripKey/killed, absorbs each
// member's own solo mover and writes the member pointers; the lead's sim row owns
// the flight (`flight.members[]`, `flight.leadCharacterID`, `flightID =
// corp_wing:<lead>`). Leaving uses the foundation's own wing ops: `leaveWing`
// (unmap + member row pointer clear), `absorb` (inside formWing) and
// `dissolveWing` (leaves every non-lead member, then resets the lead solo). This
// module never edits a lane A file and never touches the engine's internals.
//
// The switch is the same `playerCorpFlightsEnabled` (order 50: ships ON, schema
// default true). While it is off nothing forms and nothing is written;
// cleanup paths (dissolve/break/loss) still clear so flipping the switch off can
// never strand a member on a wing that no longer flies.
//
// OUTPUT: wings do not book anything. Section 8a says the gain is INFERRED from
// window/travel arithmetic ("the design does not promise more ore per rock"),
// so this module NEVER changes a booked amount - the settle keeps booking under
// the existing `pcs:<characterID>:<serial>` / courier / haul keys (design
// section 5). `recordOutput` only LOGS one line per wing work event and makes a
// replay under the same key a no-op (the "output logged" RED row).
//
// Lifecycle (idempotent; mutations keyed by the wing id, `corp_wing:<lead>`):
//   plan(candidates)          pure grouping: role+center match, <= 4 per wing
//   form(...)                 foundation formWing + per-member tripKey + extras
//   dissolve(...)             pointers cleared, members go solo
//   breakForOp(ids, {opID})   an op draft breaks wings: drafted members leave,
//                             the rest re-form (>= 2) or go solo (1)
//   onMemberLost(id, {...})   a lost hull never strands the wing; the loss keeps
//                             its per-member tripKey (wingLosses) for the settle
//   recordOutput(wingID, e)   ONE log line, replay no-op, never a booking

const MAX_WING_SIZE = 4;
const WING_PREFIX = "corp_wing:";
// Last N output keys kept on the lead row so a restart replay is still a no-op.
const OUTPUT_MEMORY = 32;
const ROLE_RE = /^[a-z][a-z0-9_]*$/;

function clone(value) { return value == null ? null : JSON.parse(JSON.stringify(value)); }
function positiveInt(value) {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function normalizeCandidate(candidate) {
  if (!candidate || typeof candidate !== "object") return null;
  const characterID = positiveInt(candidate.characterID);
  const centerID = positiveInt(candidate.centerID);
  const role = String(candidate.role || "").trim().toLowerCase();
  if (!characterID || !centerID || !ROLE_RE.test(role)) return null;
  const serial = Math.trunc(Number(candidate.serial) || 0);
  return {
    characterID,
    role,
    centerID,
    tripKey: String(candidate.tripKey || `pcs:${characterID}:${serial}`),
  };
}

// A wing is one role at one center. Two members may share a flight only when
// both match (design section 8a "same role and center").
function canFlyTogether(a, b) {
  const left = normalizeCandidate(a);
  const right = normalizeCandidate(b);
  return !!(left && right && left.role === right.role && left.centerID === right.centerID);
}

function wingIDForLeader(leaderID) { return `${WING_PREFIX}${positiveInt(leaderID)}`; }

function leaderOfWingID(wingID) {
  const match = /^corp_wing:(\d+)$/.exec(String(wingID || ""));
  return match ? Number(match[1]) : 0;
}

// Pure planner: deterministic (member ids ascending, leader = lowest id).
// Returns groups of 2..maxSize; a trailing single is returned in `singles`
// (a wing of one is not a wing - it flies solo).
function planWings(candidates, { maxSize = MAX_WING_SIZE } = {}) {
  const size = Math.min(MAX_WING_SIZE, Math.max(2, Math.trunc(Number(maxSize) || MAX_WING_SIZE)));
  const buckets = new Map();
  for (const raw of Array.isArray(candidates) ? candidates : []) {
    const member = normalizeCandidate(raw);
    if (!member) continue;
    const key = `${member.role}|${member.centerID}`;
    if (!buckets.has(key)) buckets.set(key, []);
    if (!buckets.get(key).some((seen) => seen.characterID === member.characterID)) buckets.get(key).push(member);
  }
  const groups = [];
  const singles = [];
  for (const members of buckets.values()) {
    members.sort((a, b) => a.characterID - b.characterID);
    for (let index = 0; index < members.length; index += size) {
      const chunk = members.slice(index, index + size);
      if (chunk.length >= 2) groups.push({ role: chunk[0].role, centerID: chunk[0].centerID, members: chunk });
      else singles.push(chunk[0]);
    }
  }
  groups.sort((a, b) => a.members[0].characterID - b.members[0].characterID);
  return { wings: groups, singles };
}

function createCorpWings(d = {}) {
  const engine = d.engine;
  if (!engine || typeof engine.ensure !== "function" || typeof engine.formWing !== "function" ||
      typeof engine.dissolveWing !== "function" || typeof engine.saveFlight !== "function" ||
      typeof engine.get !== "function") {
    throw new TypeError("createCorpWings requires lane A's corp flights engine");
  }
  const now = typeof d.now === "function" ? d.now : () => Date.now();
  const log = d.log || null;
  const readRow = typeof d.readRow === "function" ? d.readRow : () => null;
  // Order 50: the switch is read on every call; absent = OFF (nothing forms).
  const isEnabled = typeof d.isEnabled === "function"
    ? () => d.isEnabled() === true
    : () => d.switchOn === true;

  const cache = new Map(); // wingID -> last view (status/list only; the rows stay the truth)

  function info(line) { if (log && typeof log.info === "function") log.info(line); }

  // The wings module's own extras on the lead row (added after A merged, BC7):
  // role/center (planning + restart), formation time, output replay keys and the
  // per-member loss mirror. Never money, never ore.
  function extrasOf(leadID, mover) {
    const row = readRow(leadID);
    const flight = (row && row.flight) || {};
    return {
      wingRole: String(flight.wingRole || (mover && mover.role) || ""),
      wingCenterID: positiveInt(flight.wingCenterID),
      wingFormedAtMs: Number(flight.wingFormedAtMs) || 0,
      wingOutputs: Array.isArray(flight.wingOutputs) ? [...flight.wingOutputs] : [],
      wingLosses: Array.isArray(flight.wingLosses) ? clone(flight.wingLosses) : [],
    };
  }

  function saveExtras(leadID, patch) {
    const mover = engine.get(leadID);
    if (mover) Object.assign(mover, patch);
    return engine.saveFlight(leadID, patch);
  }

  function viewOf(mover) {
    if (!mover || !Array.isArray(mover.members) || mover.members.length < 2) return null;
    const leadID = Number(mover.leadCharacterID) || mover.characterID;
    const extras = extrasOf(leadID, mover);
    return {
      wingID: mover.flightID,
      leaderID: leadID,
      role: extras.wingRole || mover.role || "",
      centerID: extras.wingCenterID,
      formedAtMs: extras.wingFormedAtMs,
      members: mover.members.map((member) => ({
        characterID: Number(member.characterID) || 0,
        tripKey: String(member.tripKey || ""),
        killed: member.killed || null,
      })),
      outputs: extras.wingOutputs,
      losses: extras.wingLosses,
    };
  }

  function remember(view) {
    if (view) cache.set(view.wingID, view);
    return view;
  }

  function ensureMember(characterID) {
    const id = positiveInt(characterID);
    if (!id) return null;
    const known = engine.get(id);
    if (known) return known;
    return readRow(id) ? engine.ensure({ characterID: id }, now()) : null;
  }

  function get(characterID) {
    return remember(viewOf(ensureMember(characterID)));
  }

  function load(wingID) {
    const leaderID = leaderOfWingID(wingID);
    if (!leaderID) return null;
    const mover = ensureMember(leaderID);
    if (!mover || mover.flightID !== String(wingID)) return null;
    return remember(viewOf(mover));
  }

  function list() { return [...cache.values()]; }

  // One formWing write + per-member tripKey + the module's extras. formWing
  // absorbs each member's own solo mover (v3), so nothing is ticked twice.
  function formWingOn(leadID, members, { role, centerID, atMs, formedAtMs, losses }) {
    engine.ensure({ characterID: leadID, careerRole: role }, atMs);
    const written = engine.formWing(leadID, members.map((member) => member.characterID), atMs);
    if (written && written.success === false) return written;
    const mover = engine.get(leadID);
    for (const member of members) {
      const entry = mover && mover.members.find((row) => Number(row.characterID) === member.characterID);
      if (entry && entry.tripKey !== member.tripKey) engine.setMember(leadID, member.characterID, { tripKey: member.tripKey });
    }
    const patch = {
      wingRole: role,
      wingCenterID: centerID,
      wingFormedAtMs: Number(formedAtMs) || atMs,
    };
    if (Array.isArray(losses)) patch.wingLosses = clone(losses);
    return saveExtras(leadID, patch);
  }

  // R9w (FINAL-87-R8 A + B): a member that is no longer on the wing's flight keeps
  // flying. `carry` hands it a COPY of the flight the wing was flying (journey
  // re-owned, its own hull moved over) on its own mover; a flight that flies
  // nothing carries nothing. A failed carry is logged, never thrown: the wing
  // layer never fails the window code that called it.
  function carry(fromID, toID, memberIDs, atMs) {
    if (typeof engine.carryFlight !== "function") return null;
    let result = null;
    try {
      result = engine.carryFlight(fromID, toID, memberIDs, atMs);
    } catch (error) {
      result = { success: false, errorMsg: error && error.message };
    }
    if (result && result.success === false) {
      info(`[PlayerCorpWings] carry ${fromID}->${toID} refused: ${result.errorMsg || "unknown"}`);
    }
    return result;
  }

  // Remove members from a wing (break/dissolve/loss). Survivors of 2+ keep a
  // wing (a fresh mover under the lowest surviving id when the lead leaves, with
  // the wing's journey and their hulls: R9w); one survivor flies on solo with the
  // journey; a leaver flies on alone with its own copy (a lost hull carries
  // nothing). Nothing is booked.
  function transition(view, leavingIDs, { atMs = now(), reason = "break", opID = null, losses = null, carryLeavers = true } = {}) {
    const leaving = new Set(leavingIDs.map(positiveInt).filter(Boolean));
    const touched = view.members.filter((member) => leaving.has(member.characterID));
    if (touched.length === 0) return { success: true, replayed: true, wing: clone(view) };
    const oldLeader = view.leaderID;
    const remaining = view.members.filter((member) => !leaving.has(member.characterID) && !member.killed);
    const leaderLeaves = leaving.has(oldLeader);
    const nextLosses = Array.isArray(losses) ? clone(losses) : clone(view.losses);
    const lost = reason === "member-lost";
    // The leavers (not the lead, which keeps the flight's own mover) that fly on.
    const leavers = touched.filter((member) => member.characterID !== oldLeader && !member.killed && !lost && carryLeavers);
    let result = null;

    if (leaderLeaves || remaining.length < 2) {
      // v3: dissolveWing leaves every non-lead member (unmaps it and clears its
      // row pointer) and rewrites the old lead's row as a solo flight; that solo
      // mover keeps the wing's journey and the hulls.
      engine.dissolveWing(oldLeader, atMs);
      const newLead = remaining.length ? Math.min(...remaining.map((member) => member.characterID)) : 0;
      // R9w: the survivors and the leavers each get the flight carried over.
      if (newLead && newLead !== oldLeader) {
        carry(oldLeader, newLead, remaining.map((member) => member.characterID), atMs);
      }
      for (const member of leavers) carry(oldLeader, member.characterID, [member.characterID], atMs);
      if (remaining.length >= 2) {
        const survivors = remaining.map((member) => ({
          characterID: member.characterID,
          role: view.role,
          centerID: view.centerID,
          tripKey: member.tripKey,
        }));
        // The survivors were unmapped by dissolveWing; the carried mover of the
        // new lead (or a fresh one when nothing flew) becomes the wing.
        result = formWingOn(newLead, survivors, {
          role: view.role, centerID: view.centerID, atMs, formedAtMs: atMs, losses: nextLosses,
        });
      }
    } else {
      // The lead stays: each leaving member uses the foundation's leaveWing
      // (unmap + pointer clear) and flies on with its own copy; the lead row
      // keeps the wing and the extras.
      for (const member of touched) {
        engine.leaveWing(member.characterID);
        if (leavers.includes(member)) carry(oldLeader, member.characterID, [member.characterID], atMs);
      }
      if (Array.isArray(losses)) result = saveExtras(oldLeader, { wingLosses: clone(losses) });
    }
    if (result && result.success === false) return result;
    cache.delete(view.wingID);
    const nextLead = leaderLeaves || !remaining.some((member) => member.characterID === oldLeader)
      ? (remaining.length ? Math.min(...remaining.map((member) => member.characterID)) : 0)
      : oldLeader;
    const next = remaining.length >= 2 ? remember(viewOf(engine.get(nextLead))) : null;
    if (next) cache.set(next.wingID, next);
    info(`[PlayerCorpWings] ${reason} ${view.wingID} left=${[...leaving].join(",")} ` +
      `wing=${next ? next.wingID : "none"} members=${next ? next.members.map((member) => member.characterID).join(",") : "solo"}` +
      `${opID ? ` op=${opID}` : ""}`);
    return { success: true, replayed: false, wing: next ? clone(next) : null, removed: [...leaving] };
  }

  // Form one wing. Refuses (no write, no log) when the switch is off.
  function form(rawMembers, { role, centerID, atMs = now(), leaderID = 0 } = {}) {
    if (!isEnabled()) return { success: false, skipped: true, errorMsg: "PLAYER_CORP_FLIGHTS_DISABLED" };
    const normalized = (Array.isArray(rawMembers) ? rawMembers : []).map(normalizeCandidate).filter(Boolean);
    const wantedRole = String(role || (normalized[0] && normalized[0].role) || "").trim().toLowerCase();
    const wantedCenter = positiveInt(centerID || (normalized[0] && normalized[0].centerID) || 0);
    if (normalized.length < 2) return { success: false, errorMsg: "PLAYER_CORP_WING_TOO_SMALL" };
    if (normalized.length > MAX_WING_SIZE) return { success: false, errorMsg: "PLAYER_CORP_WING_TOO_LARGE" };
    if (normalized.some((member) => member.role !== wantedRole || member.centerID !== wantedCenter)) {
      return { success: false, errorMsg: "PLAYER_CORP_WING_ROLE_CENTER_MISMATCH" };
    }
    const requestedLead = positiveInt(leaderID);
    const lead = requestedLead && normalized.some((member) => member.characterID === requestedLead)
      ? requestedLead
      : Math.min(...normalized.map((member) => member.characterID));
    const ordered = [...normalized].sort((a, b) => a.characterID - b.characterID);
    const targetWingID = wingIDForLeader(lead);

    // Replay: the same wing with the same members is not formed twice.
    const existingMover = ensureMember(lead);
    const existing = viewOf(existingMover);
    const sameMembers = existing && existing.wingID === targetWingID &&
      existing.members.length === ordered.length &&
      existing.members.every((member) => ordered.some((wanted) => wanted.characterID === member.characterID));
    if (sameMembers && existing.role === wantedRole && existing.centerID === wantedCenter) {
      return { success: true, replayed: true, wing: clone(existing) };
    }

    // A member can hold one wing only: leave any other wing first.
    for (const member of ordered) {
      const current = viewOf(ensureMember(member.characterID));
      if (!current || current.wingID === targetWingID) continue;
      transition(current, [member.characterID], { atMs, reason: "reform" });
    }
    // Re-forming the same lead with a different set: old members leave through
    // the foundation's leaveWing, so no pointer or mapping is left behind.
    const target = viewOf(ensureMember(lead));
    if (target) {
      const kept = new Set(ordered.map((member) => member.characterID));
      for (const member of target.members) {
        if (kept.has(member.characterID) || member.characterID === lead) continue;
        engine.leaveWing(member.characterID);
      }
    }
    const written = formWingOn(lead, ordered, {
      role: wantedRole, centerID: wantedCenter, atMs, formedAtMs: atMs,
      losses: target ? target.losses : [],
    });
    if (written && written.success === false) return written;
    const view = remember(viewOf(engine.get(lead)));
    info(`[PlayerCorpWings] form ${view ? view.wingID : targetWingID} role=${wantedRole} center=${wantedCenter} ` +
      `leader=${lead} members=${ordered.map((member) => member.characterID).join(",")}`);
    return { success: true, replayed: false, wing: clone(view) };
  }

  function planAndForm(candidates, { atMs = now(), maxSize = MAX_WING_SIZE } = {}) {
    if (!isEnabled()) return { success: false, skipped: true, errorMsg: "PLAYER_CORP_FLIGHTS_DISABLED" };
    const planned = planWings(candidates, { maxSize });
    const formed = [];
    const errors = [];
    for (const group of planned.wings) {
      const result = form(group.members, { role: group.role, centerID: group.centerID, atMs });
      if (result.success) formed.push(result);
      else errors.push({ role: group.role, centerID: group.centerID, errorMsg: result.errorMsg });
    }
    return { success: errors.length === 0, formed, singles: planned.singles, errors };
  }

  function dissolve(wingID, { atMs = now(), reason = "dissolve" } = {}) {
    const view = load(wingID);
    if (!view) return { success: true, replayed: true, wing: null };
    const ids = view.members.filter((member) => !member.killed).map((member) => member.characterID);
    return transition(view, ids, { atMs, reason });
  }

  // An op draft (normal, lane C, or emergency, lane D1) breaks the wings it
  // touches: the drafted members leave; the rest re-form or go solo.
  // `carry: false` (a rider that leaves AT ITS OWN WINDOW START to fly its own
  // plan, fixR6 X1) takes no copy of the wing's flight: it starts its own.
  function breakForOp(characterIDs, { opID = "", atMs = now(), reason = "op-draft", carry = true } = {}) {
    const ids = [...new Set((Array.isArray(characterIDs) ? characterIDs : []).map(positiveInt).filter(Boolean))];
    const byWing = new Map();
    for (const characterID of ids) {
      const view = get(characterID);
      if (!view || !view.members.some((member) => member.characterID === characterID && !member.killed)) continue;
      if (!byWing.has(view.wingID)) byWing.set(view.wingID, { view, ids: [] });
      byWing.get(view.wingID).ids.push(characterID);
    }
    const broken = [];
    for (const { view, ids: wingIDs } of byWing.values()) {
      const result = transition(view, wingIDs, { atMs, reason, opID, carryLeavers: carry !== false });
      broken.push({
        wingID: view.wingID,
        removed: result.removed || wingIDs,
        remaining: result.wing ? result.wing.members.map((member) => member.characterID) : [],
        leaderID: result.wing ? result.wing.leaderID : 0,
        replayed: result.replayed === true,
      });
    }
    return { success: true, broken, replayed: broken.length === 0 || broken.every((row) => row.replayed) };
  }

  // 73c loss: the member leaves the flying wing; the per-member loss keeps its
  // tripKey in `wingLosses` so the settle books exactly one loss (C3/BC4).
  function onMemberLost(characterID, { atMs = now(), tripKey = "" } = {}) {
    const id = positiveInt(characterID);
    const view = id ? get(id) : null;
    if (!view) return { success: true, replayed: true, wing: null };
    const entry = view.members.find((member) => member.characterID === id);
    if (!entry || entry.killed) return { success: true, replayed: true, wing: clone(view) };
    const lossKey = String(tripKey || entry.tripKey || `pcs:${id}:0`);
    const losses = clone(view.losses);
    if (!losses.some((loss) => loss.characterID === id && loss.tripKey === lossKey)) {
      losses.push({ characterID: id, tripKey: lossKey, killed: true, atMs });
    }
    engine.setMember(view.leaderID, id, { killed: { atMs, tripKey: lossKey } });
    info(`[PlayerCorpWings] lost ${view.wingID} member=${id} tripKey=${lossKey}`);
    const result = transition(view, [id], { atMs, reason: "member-lost", losses });
    return { ...result, solo: result.wing ? [] : [id] };
  }

  // Output is LOGGED, never booked here (design section 8a: no more ore per
  // rock; the settle keeps its own exactly-once keys). A replay under the same
  // key logs nothing a second time, including after a restart (kept on the row).
  function recordOutput(wingID, { key = "", atMs = now(), activity = "", gross = 0, units = 0 } = {}) {
    if (!isEnabled()) return { success: false, skipped: true, errorMsg: "PLAYER_CORP_FLIGHTS_DISABLED" };
    const view = load(wingID);
    if (!view) return { success: false, errorMsg: "PLAYER_CORP_WING_UNKNOWN" };
    const outputKey = String(key || `${atMs}:${activity}`);
    if (view.outputs.includes(outputKey)) return { success: true, replayed: true, wing: clone(view) };
    const outputs = [...view.outputs, outputKey];
    if (outputs.length > OUTPUT_MEMORY) outputs.splice(0, outputs.length - OUTPUT_MEMORY);
    saveExtras(view.leaderID, { wingOutputs: outputs });
    info(`[PlayerCorpWings] output ${view.wingID} activity=${activity || "work"} key=${outputKey} ` +
      `gross=${Number(gross) || 0} units=${Number(units) || 0} ` +
      `members=${view.members.filter((member) => !member.killed).map((member) => member.characterID).join(",")}`);
    return { success: true, replayed: false, wing: clone(remember({ ...view, outputs })) };
  }

  function status() {
    const all = list();
    return {
      wings: all.length,
      members: all.reduce((sum, wing) => sum + wing.members.filter((member) => !member.killed).length, 0),
      losses: all.reduce((sum, wing) => sum + wing.losses.length, 0),
    };
  }

  return {
    plan: planWings,
    form,
    planAndForm,
    dissolve,
    breakForOp,
    onMemberLost,
    recordOutput,
    get,
    load,
    list,
    status,
    _testing: { cache, viewOf, wingIDForLeader, leaderOfWingID },
  };
}

module.exports = {
  createCorpWings,
  planWings,
  canFlyTogether,
  wingIDForLeader,
  leaderOfWingID,
  MAX_WING_SIZE,
  WING_PREFIX,
  OUTPUT_MEMORY,
};
