"use strict";

// One member ledger (corp work queue plan, 3.8): the only owner of "what is
// this member doing for the corp". A system that puts a member to work claims
// it here first; a claim fails while the member holds anything else, so two
// systems can never take the same member, whatever order their timers and
// awaits run in. "Free" is one question asked in one place.
//
// Saved in the planning table at /memberLedger/<corpID>/<memberID>, written
// before the system acts (the same outbox rule as every stage record), so the
// claim is the first thing that happens and a restart sees it. Nothing is
// cached: every ledger over the same repo and table sees the same entries.
//
//   claim(corpID, memberID, { kind, ref, label, untilMs }) -> { success, holder?, errorMsg? }
//       compare-and-set: fails (MEMBER_BUSY, with the holder) when the member
//       holds anything else; the same ref again is a no-op success.
//   release(corpID, memberID, ref) -> { success, data: { released } }
//       only the holder's ref releases.
//   holder(corpID, memberID) -> { kind, ref, label, sinceMs, untilMs } | null
//   isFree(corpID, memberID) -> bool
//   list(corpID) -> [{ memberID, kind, ref, label, sinceMs, untilMs }]
//
// Restart safety (reconcile): every system that claims registers a source,
// active(corpID) -> [{ memberID, kind, ref, label }], the members it still has
// live records for. reconcile(corpID) releases an entry whose ref no source
// reports once it has stayed unreported for one whole pass (with a warning),
// and claims back a live record that has no entry. So the ledger and the stage
// records never disagree for long. The one-pass grace covers a claim made just
// before its record is written (a PI pickup claims before eve.js is asked to
// pay the colony's setup).
//
// A source names the kinds it owns (registerSource(name, active, kinds)), and
// reconcile releases only entries of a kind some source of this ledger owns:
// entries are shared by every ledger over the table but sources are not, so
// a ledger must never let go of a hold whose system registered elsewhere.
//
// Listener (optional): createMemberLedger({ onClaim, onRelease }). onClaim(
// { corpID, memberID, kind, ref, label, sinceMs }) is called after a new entry
// is written, onRelease({ corpID, memberID, kind, ref }) after one is removed,
// reconcile's releases and claims-back included. A claim of the ref already
// held is not a new entry. A listener that throws is logged, never passed on
// to the claimer. Wiring uses it to cut the idle windows of members sent on a
// work trip (lib/members/workHolds).

const PLANNING_TABLE = "playerCorpPlanning";

// What a member can hold. One at a time.
//   install   an industry job claim, held while it is claimed and installing
//             only; a running job holds the batch, not the member
//   deliver   delivering a finished industry job (one pass)
//   haul      a center delivery between the corp's offices
//   courier   a courier contract
//   pi        a PI pickup trip
//   kit       taking a ship kit
//   trade     a trader's sale
//   relocate  a move to another base
//   travel    a work trip into skill range: out, the work, and home again
//             (lib/members/workTrips)
//   reprocess reprocessing corp ore by a member already at the refining
//             station (one pass); one who must fly there holds "travel"
//             (reprocessing plan R-2, lib/jobs/reprocessForJobs)
//   op        a fleet op
const KINDS = Object.freeze(["install", "deliver", "haul", "courier", "pi", "kit", "trade", "relocate", "travel", "reprocess", "op"]);
const KIND_SET = new Set(KINDS);

// Work trips (work queue phase 2, 2.2): kinds that take the member out of its
// idle work for the whole trip, so its idle window is cut when one is claimed
// and resumes when it is released, and that are offered only to members whose
// own work they are. Ops cut windows too, through their own calls. "travel"
// is a work trip into range (phase 2 step P2-1b, lib/members/workTrips).
const TRIP_KINDS = Object.freeze(["haul", "courier", "pi", "kit", "relocate", "travel"]);
const TRIP_KIND_SET = new Set(TRIP_KINDS);

function isTripKind(kind) {
  return TRIP_KIND_SET.has(String(kind || ""));
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A repo for a ledger built without one (tests, or a planner with no table).
function memoryRepo() {
  const rows = new Map();
  return {
    read: (table, path) => {
      if (rows.has(path)) return { success: true, data: JSON.parse(JSON.stringify(rows.get(path))) };
      const data = {};
      for (const [key, value] of rows) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows.set(path, JSON.parse(JSON.stringify(value)));
      return { success: true };
    },
    remove: (table, path) => {
      rows.delete(path);
      return { success: true };
    },
  };
}

function createMemberLedger(deps = {}) {
  const repo = deps.repo || memoryRepo();
  const table = deps.table || PLANNING_TABLE;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const sources = new Map(); // name -> { active(corpID), kinds: Set | null (every kind) }
  const unreported = new Map(); // corpID -> Set of "memberID|ref" seen without a live record last pass
  const onClaim = typeof deps.onClaim === "function" ? deps.onClaim : null;
  const onRelease = typeof deps.onRelease === "function" ? deps.onRelease : null;

  function warn(message) {
    if (log) log.warn(`[ledger] ${message}`);
  }

  function notify(listener, event) {
    if (!listener) return;
    try {
      listener(event);
    } catch (error) {
      warn(`corp=${event.corpID} member=${event.memberID} listener failed for ${event.ref}: ${error.message}`);
    }
  }

  const pathOf = (corpID, memberID) => `/memberLedger/${corpID}/${memberID}`;

  function valid(entry) {
    return Boolean(entry && typeof entry === "object" && entry.ref && entry.kind);
  }

  // The entry, null when there is none, or UNREADABLE when the read threw.
  const UNREADABLE = Symbol("unreadable");
  function readRaw(corpID, memberID) {
    try {
      const result = repo.read(table, pathOf(corpID, memberID));
      return result && result.success === true && valid(result.data) ? result.data : null;
    } catch (error) {
      warn(`corp=${corpID} member=${memberID} unreadable: ${error.message}`);
      return UNREADABLE;
    }
  }

  function readEntry(corpID, memberID) {
    const entry = readRaw(corpID, memberID);
    return entry === UNREADABLE ? null : entry;
  }

  function view(entry) {
    return {
      kind: entry.kind,
      ref: entry.ref,
      label: entry.label || null,
      sinceMs: Number(entry.sinceMs) || 0,
      untilMs: Number(entry.untilMs) > 0 ? Number(entry.untilMs) : null,
    };
  }

  function holder(corporationID, memberID) {
    const corpID = toPositiveInt(corporationID, 0);
    const member = toPositiveInt(memberID, 0);
    if (!corpID || !member) return null;
    const entry = readEntry(corpID, member);
    return entry ? view(entry) : null;
  }

  function isFree(corporationID, memberID) {
    return holder(corporationID, memberID) === null;
  }

  function claim(corporationID, memberID, request = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const member = toPositiveInt(memberID, 0);
    const kind = String(request.kind || "");
    const ref = String(request.ref || "");
    if (!corpID || !member || !KIND_SET.has(kind) || !ref) return { success: false, errorMsg: "LEDGER_CLAIM_INVALID" };
    // An unreadable entry may be someone's hold: never written over.
    const current = readRaw(corpID, member);
    if (current === UNREADABLE) return { success: false, errorMsg: "LEDGER_UNREADABLE" };
    if (current) {
      if (current.ref === ref) return { success: true, holder: view(current) };
      return { success: false, errorMsg: "MEMBER_BUSY", holder: view(current) };
    }
    const entry = {
      memberID: member,
      kind,
      ref,
      label: request.label ? String(request.label).slice(0, 120) : null,
      sinceMs: now(),
      ...(Number(request.untilMs) > 0 ? { untilMs: Number(request.untilMs) } : {}),
    };
    let written = null;
    try {
      written = repo.write(table, pathOf(corpID, member), entry);
    } catch (error) {
      written = { success: false, errorMsg: error.message };
    }
    if (written && written.success === false) return { success: false, errorMsg: "LEDGER_NOT_SAVED", detail: written.errorMsg };
    notify(onClaim, { corpID, memberID: member, kind, ref, label: entry.label, sinceMs: entry.sinceMs });
    return { success: true, holder: view(entry) };
  }

  function release(corporationID, memberID, ref) {
    const corpID = toPositiveInt(corporationID, 0);
    const member = toPositiveInt(memberID, 0);
    const current = corpID && member ? readEntry(corpID, member) : null;
    if (!current || current.ref !== String(ref || "")) return { success: true, data: { released: false } };
    let removed = null;
    try {
      removed = repo.remove(table, pathOf(corpID, member));
    } catch (error) {
      removed = { success: false, errorMsg: error.message };
    }
    if (removed && removed.success === false) return { success: false, errorMsg: "LEDGER_NOT_SAVED", detail: removed.errorMsg };
    notify(onRelease, { corpID, memberID: member, kind: current.kind, ref: current.ref });
    return { success: true, data: { released: true } };
  }

  function list(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return [];
    let data = {};
    try {
      const result = repo.read(table, `/memberLedger/${corpID}`);
      data = result && result.success === true && result.data && typeof result.data === "object" ? result.data : {};
    } catch (error) {
      warn(`corp=${corpID} unreadable: ${error.message}`);
    }
    return Object.entries(data)
      .filter(([, entry]) => valid(entry))
      .map(([key, entry]) => ({ memberID: toPositiveInt(entry.memberID, 0) || toPositiveInt(key, 0), ...view(entry) }))
      .filter((entry) => entry.memberID)
      .sort((a, b) => a.memberID - b.memberID);
  }

  // name: one per system ("couriers"); active(corpID) -> [{ memberID, kind, ref, label }];
  // kinds: the kinds the system owns (every kind when left out). Registering
  // a name again replaces it.
  function registerSource(name, active, kinds = null) {
    if (!name || typeof active !== "function") return;
    const owned = Array.isArray(kinds) ? new Set(kinds.filter((kind) => KIND_SET.has(kind))) : null;
    sources.set(String(name), { active, kinds: owned });
  }

  // Whether some source of this ledger owns the kind (and so reports its records).
  function owned(kind) {
    for (const source of sources.values()) if (!source.kinds || source.kinds.has(kind)) return true;
    return false;
  }

  // Once per pass per corp. Never throws.
  function reconcile(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const out = { released: [], reclaimed: [] };
    if (!corpID) return out;
    const live = new Map(); // ref -> record
    let complete = true;
    for (const [name, { active }] of sources) {
      try {
        for (const record of active(corpID) || []) {
          const memberID = toPositiveInt(record && record.memberID, 0);
          if (memberID && record.ref && KIND_SET.has(record.kind)) live.set(String(record.ref), { ...record, memberID });
        }
      } catch (error) {
        complete = false;
        warn(`corp=${corpID} source ${name} unreadable: ${error.message}`);
      }
    }
    const entries = list(corpID);
    const seen = unreported.get(corpID) || new Set();
    const next = new Set();
    // An unreadable source leaves every entry alone this pass: its refs are unknown.
    if (complete) {
      for (const entry of entries) {
        // A kind no source here owns belongs to a system on another ledger.
        if (live.has(entry.ref) || !owned(entry.kind)) continue;
        const key = `${entry.memberID}|${entry.ref}`;
        if (!seen.has(key)) {
          next.add(key);
          continue;
        }
        const released = release(corpID, entry.memberID, entry.ref);
        if (released.success && released.data.released) {
          out.released.push({ memberID: entry.memberID, kind: entry.kind, ref: entry.ref });
          warn(`corp=${corpID} member=${entry.memberID} released ${entry.ref}: no live record`);
        }
      }
    }
    unreported.set(corpID, next);
    const held = new Map(entries.map((entry) => [entry.memberID, entry]));
    for (const record of live.values()) {
      const current = held.get(record.memberID);
      if (current && current.ref === record.ref) continue;
      if (current && !out.released.some((gone) => gone.ref === current.ref)) {
        warn(`corp=${corpID} member=${record.memberID} has ${record.ref} but the ledger holds ${current.ref}`);
        continue;
      }
      const claimed = claim(corpID, record.memberID, { kind: record.kind, ref: record.ref, label: record.label });
      if (claimed.success) {
        out.reclaimed.push({ memberID: record.memberID, kind: record.kind, ref: record.ref });
        warn(`corp=${corpID} member=${record.memberID} claimed back for ${record.ref}`);
      }
    }
    return out;
  }

  return Object.freeze({ claim, holder, isFree, list, reconcile, registerSource, release });
}

module.exports = { KINDS, PLANNING_TABLE, TRIP_KINDS, createMemberLedger, isTripKind };
