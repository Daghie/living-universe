"use strict";

// The corp work queue (corp work queue plan, section 3): one queue of corp
// work per corporation. Producers publish the work orders they want open, each
// with a priority; consumers know how to do one type of order; the dispatcher
// hands the open orders, best score first, to free members. The queue owns one
// thing: which member takes which work, and when. The consumers' own stage
// records (reservations, /couriers, /deliveries, /piPickups) keep their
// restart safety; an order only points at them through `ref`.
//
// Orders are saved in the planning table at /workQueue/<corpID>/<encoded
// orderID>. Nothing is cached: every queue over the same repo and table sees
// the same orders, so the stamps (readySinceMs) survive a restart. A done or
// cancelled order leaves the store when it closes; the wait log
// (/workQueueWaits/<corpID>, last 500 assignments within 7 days) keeps how
// long each assigned order waited.
//
// Order: { orderID, type, producer, label, priority, reason, readySinceMs,
//   headStartAdjustMin?: minutes added to the priority's head start (negative:
//     a little below the others of its priority; "High (+1 h)" for -60 on high),
//   needs: { roles, onlyMemberID, stationID, skills: [{ typeID, level }] },
//   payload, state: "open" | "assigned", memberID, assignedAtMs, ref,
//   hold: { kind, ref } }
//
//   publish(corpID, producer, orders) -> { added, updated, cancelled }
//       the full list of orders the producer wants open: adds new ones
//       (readySinceMs as given, else now), updates open ones (label, priority,
//       reason, needs, payload, and readySinceMs when given), cancels the
//       producer's open orders no longer listed. Assigned orders are never
//       touched: only their consumer finishes them.
//   consumer({ type, roles, kind?, fit, start, finished, hold?, ownForAll? })
//       roles: the professions whose own work this type is.
//       ownForAll: the type belongs to no profession and is every member's
//           own work (reprocessing, done by whoever wastes least, any career:
//           reprocessing plan R-2). It may then be a trip for any member, and
//           it never makes a member pass over other work ("own work first"
//           below counts only the professions' own work).
//       fit(corpID, order, member) -> null | { cost, data, fallback? } | { blocked: "why", closeness }
//           closeness (number, default 0): how near this member came to
//           taking it; the order's blockedBy is the reason of the member that
//           came closest (the first one on a tie).
//           fallback: the member fits only the long way round (a work trip
//           into range, phase 2 step P2-1b). Such a fit is used only while no
//           member who fits it plainly took other work earlier in the pass:
//           that member is free again soon, so the order waits for it.
//       start(corpID, order, member, data) -> (Promise of) { success, ref, errorMsg, memberTurnOver? }
//           memberTurnOver on a failure: the member's fault, not the order's;
//           the member takes nothing more this pass and the order is offered
//           to the next candidate (otherwise one start per order per pass).
//       finished(corpID, order) -> bool: the work behind ref is done or gone.
//       load(corpID, member) -> number (optional): the member's running jobs;
//           the last tie-break among equal fits (fewest first, then memberID).
//       hold(corpID, order, member, data) -> { kind, ref, label }: the ledger
//           hold the dispatcher takes before start; it must be the ref the
//           consumer's own record reports to the ledger. Default: kind from
//           the type (KIND_OF_TYPE, or the consumer's `kind`), ref the orderID.
//   dispatch(corpID, { types }) -> Promise<{ done, assigned, blocked }>
//       one pass (3.6): marks finished orders done, then hands open orders,
//       best score first, to free members. `types` limits it to those types.
//   settle(corpID, { types }) -> [orderID]
//       marks finished orders done on its own, so a pass can close them before
//       its producers publish (an order closed this way can be listed again at
//       once, as new work). dispatch settles too.
//   describe(corpID) -> { orders, counts, medians, summary }
//   summary(corpID) -> { open, assigned, oldestWaitMin } (of the last pass's view, as page())
//   page(corpID, { filter, type, offset, limit }) -> { counts, chips, rows, total, offset, limit, medians, medianWords, rule }
//       one page for the window's Work Queue page (limit default 25, max 50)
//   score(order, nowMs) -> number; scoreParts(order, nowMs)
//
// Score (3.3): HEAD_START[priority] + minutesWaiting * RATE[type]. Filler
// starts at -100000 and never climbs, so it is only done when nothing else
// fits. Ties: older readySinceMs, then orderID.
//
// Free members (3.6, 3.8): ledger.isFree and docked (and, with a member
// schedule, online and not on a break). The dispatcher claims the
// member in the ledger before start() and releases it when start() fails.
// After a successful start the hold is the consumer's: its record keeps it and
// lets go (instant work, install and deliver, in the same pass). When an order
// is marked done the dispatcher also releases its hold, a no-op when the
// consumer already did.
//
// Trips (work queue phase 2, 2.2): an order whose consumer holds a trip kind
// (memberLedger TRIP_KINDS: haul, courier, pi, kit, relocate, travel) cuts
// the member's idle window for the whole trip, so it is offered only to
// members whose own work it is (own role, or onlyMemberID).

const { encodeKey } = require("./reservations");
const { KINDS: LEDGER_KINDS, isTripKind } = require("../members/memberLedger");
const { canTakeWork } = require("../members/memberSchedule");

const PLANNING_TABLE = "playerCorpPlanning";
const PRIORITIES = Object.freeze(["urgent", "high", "normal", "low", "filler"]);
const PRIORITY_SET = new Set(PRIORITIES);
const DEFAULT_HEAD_START = Object.freeze({ urgent: 240, high: 120, normal: 0, low: -120 });
const FILLER_HEAD_START = -100000;
const DEFAULT_RATE = 1;
// The ledger kind a type holds when its consumer names none.
const LEDGER_KIND_SET = new Set(LEDGER_KINDS);
const KIND_OF_TYPE = Object.freeze({
  build: "install",
  science: "install",
  sale: "install",
  deliver: "deliver",
  haul: "haul",
  courier: "courier",
  pi: "pi",
  kit: "kit",
  trade: "trade",
  relocate: "relocate",
  reprocess: "reprocess",
});
const MAX_WAITS = 500;
const WAIT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const MAX_TEXT = 120;
const PAGE_DEFAULT = 25;
const PAGE_MAX = 50;
// A last-pass view older than this is not trusted (passes stopped, e.g. no
// stand-in session): the page and badge read the store again.
const VIEW_MAX_AGE_MS = 10 * MINUTE_MS;
// The Work Queue page's state buttons, in order: filter -> word.
const PAGE_STATES = Object.freeze([["all", "All"], ["open", "Open"], ["assigned", "Taken"], ["blocked", "Blocked"]]);

// A head start in words for the explanation (3.11): "4 hours", "1 hour", "90 minutes".
function spanWords(minutes) {
  const span = Math.abs(Math.round(minutes));
  if (span % 60) return span === 1 ? "1 minute" : `${span} minutes`;
  return span === 60 ? "1 hour" : `${span / 60} hours`;
}

// A wait in the window's words: "5 min", "4 h", "1 h 20 min".
function waitWords(minutes) {
  const total = Math.max(0, Math.floor(Number(minutes) || 0));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (!hours) return `${rest} min`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

// The fields of an order the window's view reads (row(), page(), summaryOf(), byScore()).
const VIEW_FIELDS = Object.freeze(["orderID", "type", "producer", "label", "priority", "reason", "state", "readySinceMs", "assignedAtMs", "memberID", "ref", "headStartAdjustMin"]);
const viewOf = (order) => Object.fromEntries(VIEW_FIELDS.map((key) => [key, order[key]]));

const capital = (word) => word.charAt(0).toUpperCase() + word.slice(1);
// A queue type as its chip names it: "Build", "PI".
const typeWord = (type) => (type === "pi" ? "PI" : capital(type));

// An order's score as its parts, in words (3.11): "Urgent (+4 h) \u00b7 waited 1 h 20 min".
function scoreWords({ priority, headStartMin, waitedMin }) {
  const level = String(priority || "normal");
  let word = capital(level);
  if (headStartMin && level !== "filler") word += ` (${headStartMin > 0 ? "+" : "-"}${waitWords(Math.abs(headStartMin))})`;
  return `${word} \u00b7 waited ${waitWords(waitedMin)}`;
}

// The 3.11 explanation of the order work is done in, with this corp's head starts.
function ruleText(headStart) {
  const words = (given) => {
    const minutes = Math.round(Number(given) || 0);
    return minutes > 0 ? spanWords(minutes) : minutes < 0 ? `starts ${spanWords(minutes)} behind` : "none";
  };
  return "Work is done in order of priority plus waiting time. Urgent work counts as if it had already waited " +
    `${words(headStart.urgent)}, high ${words(headStart.high)}, normal ${words(headStart.normal)}, and low ${words(headStart.low)}. ` +
    "Every order gains one minute for every minute it waits, so older work always catches up on other work. " +
    "Work meant for one named member waits until that member is online, docked and free. " +
    "Filler work (sale builds) is only done when nothing else is waiting.";
}

// "14:05" in the server's local time, for "back ~HH:MM".
function clockWords(ms) {
  const at = new Date(Number(ms));
  const two = (value) => String(value).padStart(2, "0");
  return `${two(at.getHours())}:${two(at.getMinutes())}`;
}

// Digest lines: at most one per corp per this many minutes (deps.digestMs overrides; 0 = every pass).
const DIGEST_EVERY_MS = 10 * MINUTE_MS;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function text(value) {
  return value === undefined || value === null || value === "" ? null : String(value).slice(0, MAX_TEXT);
}

function medianOf(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// A member's professions (3.5): roles are everything it can be asked to do
// (career, sub, and "pi" for a PI pilot); own roles are what it takes first,
// the sub and the PI track, or its career when it has neither.
function professionsOf(member = {}) {
  const pick = (list) => [...new Set((list || []).filter(Boolean).map(String))];
  const roles = Array.isArray(member.roles) ? pick(member.roles)
    : pick([member.career, member.sub, member.isPiPilot ? "pi" : null]);
  let own = Array.isArray(member.ownRoles) ? pick(member.ownRoles) : null;
  if (!own) {
    own = pick([member.sub, member.isPiPilot ? "pi" : null]).filter((role) => roles.includes(role));
    if (!own.length) own = roles.filter((role) => role !== member.career);
    if (!own.length) own = roles.slice();
  }
  return { roles, own };
}

// A repo for a queue built without one (tests).
function memoryRepo() {
  const rows = new Map();
  return {
    read: (table, path) => {
      if (rows.has(path)) return { success: true, data: clone(rows.get(path)) };
      const data = {};
      for (const [key, value] of rows) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = clone(value);
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows.set(path, clone(value));
      return { success: true };
    },
    remove: (table, path) => {
      rows.delete(path);
      return { success: true };
    },
  };
}

function createWorkQueue(deps = {}) {
  const repo = deps.repo || memoryRepo();
  const table = deps.table || PLANNING_TABLE;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const ledger = deps.ledger || null;
  // member schedules (lib/members/memberSchedule); optional. An
  // offline member, or one on a break, is not free: it takes nothing new (work
  // it holds finishes). Without it every docked, unheld member is free.
  const memberSchedule = deps.schedule || null;
  const log = deps.log || null;
  // members(corpID) -> [{ memberID, career, sub, isPiPilot, roles?, ownRoles?,
  // docked, homeStationID, skills }]
  const readMembers = typeof deps.members === "function" ? deps.members : () => [];
  // memberName(memberID) -> name or null: a cheap lookup for page(). Without it
  // page() reads members() once (which settles every member's training).
  const memberName = typeof deps.memberName === "function" ? deps.memberName : null;
  const consumers = new Map(); // type -> consumer
  const lastPass = new Map(); // corpID -> { atMs, blocked: Map(orderID -> why), sorted, medians }
  const running = new Set(); // corpIDs with a dispatch in flight

  function info(message) {
    if (log && typeof log.info === "function") log.info(`[queue] ${message}`);
  }
  function warn(message) {
    if (log && typeof log.warn === "function") log.warn(`[queue] ${message}`);
  }

  function settings() {
    let block = {};
    try {
      const given = typeof deps.settings === "function" ? deps.settings() : deps.settings;
      block = given && typeof given === "object" ? given : {};
    } catch (error) {
      warn(`settings unreadable: ${error.message}`);
    }
    const headStart = { ...DEFAULT_HEAD_START };
    for (const key of Object.keys(DEFAULT_HEAD_START)) {
      const value = Number(block.headStartMinutes && block.headStartMinutes[key]);
      if (Number.isFinite(value)) headStart[key] = value;
    }
    const rate = {};
    for (const [key, given] of Object.entries(block.rate || {})) {
      const value = Number(given);
      if (Number.isFinite(value) && value >= 0) rate[key] = value;
    }
    return { headStart, rate };
  }

  // The score as its parts (3.11), so the window can explain it.
  function scoreParts(order, nowMs = now(), config = settings()) {
    const filler = order.priority === "filler";
    const headStartMin = filler ? FILLER_HEAD_START : (config.headStart[order.priority] ?? 0) + adjust(order.headStartAdjustMin);
    const until = order.state === "assigned" && Number(order.assignedAtMs) > 0 ? Number(order.assignedAtMs) : nowMs;
    const waitedMin = Math.max(0, (until - (Number(order.readySinceMs) || until)) / MINUTE_MS);
    const rate = filler ? 0 : (config.rate[order.type] ?? DEFAULT_RATE);
    return { priority: order.priority, headStartMin, waitedMin, rate, score: headStartMin + waitedMin * rate };
  }

  function score(order, nowMs = now()) {
    return scoreParts(order, nowMs).score;
  }

  // Best first: higher score, then older readySinceMs, then orderID.
  function byScore(nowMs, config) {
    const cache = new Map();
    const of = (order) => {
      if (!cache.has(order.orderID)) cache.set(order.orderID, scoreParts(order, nowMs, config).score);
      return cache.get(order.orderID);
    };
    return (a, b) => (of(b) - of(a)) ||
      ((Number(a.readySinceMs) || 0) - (Number(b.readySinceMs) || 0)) ||
      String(a.orderID).localeCompare(String(b.orderID));
  }

  const pathOf = (corpID, orderID) => `/workQueue/${corpID}/${encodeKey(orderID)}`;

  function valid(order) {
    return Boolean(order && typeof order === "object" && order.orderID && order.type &&
      (order.state === "open" || order.state === "assigned"));
  }

  function readOrders(corpID) {
    try {
      const result = repo.read(table, `/workQueue/${corpID}`);
      const data = result && result.success === true && result.data && typeof result.data === "object" ? result.data : {};
      return Object.values(data).filter(valid);
    } catch (error) {
      warn(`corp=${corpID} unreadable: ${error.message}`);
      return [];
    }
  }

  function readOrder(corpID, orderID) {
    try {
      const result = repo.read(table, pathOf(corpID, orderID));
      return result && result.success === true && valid(result.data) ? result.data : null;
    } catch (error) {
      warn(`corp=${corpID} order ${orderID} unreadable: ${error.message}`);
      return null;
    }
  }

  function save(corpID, order) {
    try {
      const written = repo.write(table, pathOf(corpID, order.orderID), order);
      return !(written && written.success === false);
    } catch (error) {
      warn(`corp=${corpID} order ${order.orderID} not saved: ${error.message}`);
      return false;
    }
  }

  function drop(corpID, orderID) {
    try {
      repo.remove(table, pathOf(corpID, orderID));
    } catch (error) {
      warn(`corp=${corpID} order ${orderID} not removed: ${error.message}`);
    }
  }

  function normalNeeds(needs = {}) {
    const roles = Array.isArray(needs.roles) ? [...new Set(needs.roles.filter(Boolean).map(String))] : [];
    const skills = Array.isArray(needs.skills)
      ? needs.skills.map((skill) => ({ typeID: toPositiveInt(skill && skill.typeID, 0), level: Math.max(0, Math.trunc(Number(skill && skill.level) || 0)) }))
        .filter((skill) => skill.typeID)
      : [];
    return {
      roles,
      onlyMemberID: toPositiveInt(needs.onlyMemberID, 0) || null,
      stationID: toPositiveInt(needs.stationID, 0) || null,
      skills,
    };
  }

  // An order's own head start adjustment: a finite number of minutes, else 0.
  const adjust = (value) => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : 0);

  // What a producer said, cleaned: the fields publish may set.
  function incoming(producer, given) {
    if (!given || typeof given !== "object" || !given.orderID || !given.type) return null;
    const ready = Number(given.readySinceMs);
    return {
      orderID: String(given.orderID),
      type: String(given.type),
      producer,
      label: text(given.label) || String(given.orderID),
      priority: PRIORITY_SET.has(given.priority) ? given.priority : "normal",
      reason: text(given.reason),
      readySinceMs: Number.isFinite(ready) && ready > 0 ? ready : null,
      ...(adjust(given.headStartAdjustMin) ? { headStartAdjustMin: adjust(given.headStartAdjustMin) } : {}),
      needs: normalNeeds(given.needs),
      payload: given.payload === undefined ? null : clone(given.payload),
    };
  }

  function publish(corporationID, producerName, list = []) {
    const corpID = toPositiveInt(corporationID, 0);
    const producer = String(producerName || "");
    const out = { added: [], updated: [], cancelled: [] };
    if (!corpID || !producer) return out;
    const nowMs = now();
    const wanted = new Map();
    for (const given of Array.isArray(list) ? list : []) {
      const order = incoming(producer, given);
      if (order && !wanted.has(order.orderID)) wanted.set(order.orderID, order);
    }
    const stored = new Map(readOrders(corpID).map((order) => [order.orderID, order]));
    for (const [orderID, order] of wanted) {
      const current = stored.get(orderID);
      if (current && current.producer !== producer) {
        warn(`corp=${corpID} ${producer} published ${orderID}, which belongs to ${current.producer}`);
        continue;
      }
      if (current && current.state !== "open") continue;
      if (!current) {
        const added = {
          orderID,
          type: order.type,
          producer,
          label: order.label,
          priority: order.priority,
          reason: order.reason,
          readySinceMs: order.readySinceMs || nowMs,
          needs: order.needs,
          payload: order.payload,
          state: "open",
          memberID: null,
          assignedAtMs: null,
          ref: null,
          hold: null,
          ...(order.headStartAdjustMin ? { headStartAdjustMin: order.headStartAdjustMin } : {}),
        };
        if (save(corpID, added)) out.added.push(orderID);
        continue;
      }
      const { headStartAdjustMin: _before, ...rest } = current;
      const next = {
        ...rest,
        ...(order.headStartAdjustMin ? { headStartAdjustMin: order.headStartAdjustMin } : {}),
        type: order.type,
        label: order.label,
        priority: order.priority,
        reason: order.reason,
        needs: order.needs,
        payload: order.payload,
        readySinceMs: order.readySinceMs || current.readySinceMs || nowMs,
      };
      if (JSON.stringify(next) !== JSON.stringify(current) && save(corpID, next)) out.updated.push(orderID);
    }
    for (const order of stored.values()) {
      if (order.producer !== producer || order.state !== "open" || wanted.has(order.orderID)) continue;
      drop(corpID, order.orderID);
      out.cancelled.push(order.orderID);
    }
    return out;
  }

  function consumer(spec = {}) {
    const type = String(spec.type || "");
    // finished is required: without it an assigned order would never close.
    if (!type || typeof spec.fit !== "function" || typeof spec.start !== "function" || typeof spec.finished !== "function") {
      throw new TypeError("workQueue.consumer needs a type, fit, start and finished");
    }
    const kind = spec.kind ? String(spec.kind) : (KIND_OF_TYPE[type] || null);
    if (!kind || !LEDGER_KIND_SET.has(kind)) throw new TypeError(`workQueue.consumer ${type} needs a ledger kind`);
    consumers.set(type, Object.freeze({
      type,
      roles: Array.isArray(spec.roles) ? [...new Set(spec.roles.filter(Boolean).map(String))] : [],
      kind,
      fit: spec.fit,
      start: spec.start,
      finished: spec.finished,
      hold: typeof spec.hold === "function" ? spec.hold : null,
      load: typeof spec.load === "function" ? spec.load : null,
      ownForAll: spec.ownForAll === true,
    }));
  }

  function recordWait(corpID, order) {
    const nowMs = now();
    let entries = [];
    try {
      const result = repo.read(table, `/workQueueWaits/${corpID}`);
      entries = result && result.success === true && result.data && Array.isArray(result.data.entries) ? result.data.entries : [];
    } catch (error) {
      warn(`corp=${corpID} wait log unreadable: ${error.message}`);
    }
    entries = entries.filter((entry) => nowMs - Number(entry.assignedAtMs) <= WAIT_KEEP_MS && entry.orderID !== order.orderID);
    entries.push({ orderID: order.orderID, type: order.type, readySinceMs: order.readySinceMs, assignedAtMs: order.assignedAtMs });
    try {
      repo.write(table, `/workQueueWaits/${corpID}`, { entries: entries.slice(-MAX_WAITS) });
    } catch (error) {
      warn(`corp=${corpID} wait log not saved: ${error.message}`);
    }
  }

  // The median wait (ready -> assigned) per type over the last 24 hours, in minutes.
  function medians(corpID, nowMs = now()) {
    let entries = [];
    try {
      const result = repo.read(table, `/workQueueWaits/${corpID}`);
      entries = result && result.success === true && result.data && Array.isArray(result.data.entries) ? result.data.entries : [];
    } catch (error) {
      warn(`corp=${corpID} wait log unreadable: ${error.message}`);
    }
    const byType = new Map();
    for (const entry of entries) {
      if (nowMs - Number(entry.assignedAtMs) >= DAY_MS) continue;
      const waited = Math.max(0, Number(entry.assignedAtMs) - Number(entry.readySinceMs)) / MINUTE_MS;
      if (!byType.has(entry.type)) byType.set(entry.type, []);
      byType.get(entry.type).push(waited);
    }
    const out = {};
    for (const [type, waits] of byType) out[type] = Math.round(medianOf(waits));
    return out;
  }

  function release(corpID, order) {
    if (!ledger || !order.hold || !order.memberID) return;
    try {
      ledger.release(corpID, order.memberID, order.hold.ref);
    } catch (error) {
      warn(`corp=${corpID} ${order.orderID} hold not released: ${error.message}`);
    }
  }

  // Whether the member meets the order's needs (never the payload).
  function meetsNeeds(order, member, professions) {
    const needs = order.needs || {};
    if (needs.onlyMemberID) {
      if (toPositiveInt(member.memberID, 0) !== needs.onlyMemberID) return false;
    } else {
      const wanted = needs.roles && needs.roles.length ? needs.roles : (consumers.get(order.type) || {}).roles || [];
      if (wanted.length && !wanted.some((role) => professions.roles.includes(role))) return false;
    }
    // A trip interrupts the member's idle work: only its own work may.
    const owner = consumers.get(order.type);
    if (owner && isTripKind(owner.kind) && !isOwn(order, toPositiveInt(member.memberID, 0), professions)) return false;
    if (needs.stationID && toPositiveInt(member.homeStationID, 0) !== needs.stationID) return false;
    for (const skill of needs.skills || []) {
      if ((Number(member.skills && member.skills[skill.typeID]) || 0) < skill.level) return false;
    }
    return true;
  }

  // An order is a member's own work when the type's consumer names one of its
  // own roles, or when the order is only for that member. A type that is
  // every member's own work (ownForAll) is.
  function isOwn(order, memberID, professions) {
    if (order.needs && order.needs.onlyMemberID) return order.needs.onlyMemberID === memberID;
    const owner = consumers.get(order.type);
    return Boolean(owner && (owner.ownForAll || owner.roles.some((role) => professions.own.includes(role))));
  }

  // away: filled with memberID -> why that member is not free this pass
  // ("offline", "undocked", "held by ..."), so a blocked order can say it.
  function awayWords(corpID, memberID) {
    const at = now();
    if (memberSchedule && !canTakeWork(memberSchedule, memberID, at)) {
      let state = null;
      let nextMs = null;
      try {
        state = memberSchedule.stateAt(memberID, at);
        nextMs = state && state.online === false ? state.nextLogonAtMs : (typeof memberSchedule.nextChange === "function" ? memberSchedule.nextChange(memberID, at) : null);
      } catch (_) {
        nextMs = null;
      }
      const back = Number(nextMs) > at ? ` (back ~${clockWords(nextMs)})` : "";
      return state && state.online !== false && state.onBreak ? `its member is on a break${back}` : `its member is offline${back}`;
    }
    return null;
  }

  function heldWords(corpID, memberID) {
    let hold = null;
    try {
      hold = ledger ? ledger.holder(corpID, memberID) : null;
    } catch (_) {
      hold = null;
    }
    return hold ? `held by ${hold.label || hold.kind}` : null;
  }

  function freeMembers(corpID, away = new Map()) {
    let members = [];
    try {
      members = readMembers(corpID) || [];
    } catch (error) {
      warn(`corp=${corpID} members unreadable: ${error.message}`);
    }
    const out = [];
    const seen = new Set();
    for (const member of members) {
      const memberID = toPositiveInt(member && member.memberID, 0);
      if (!memberID || seen.has(memberID)) continue;
      if (member.docked === false) {
        seen.add(memberID);
        away.set(memberID, "undocked");
        continue;
      }
      seen.add(memberID);
      if (ledger && !ledger.isFree(corpID, memberID)) {
        away.set(memberID, heldWords(corpID, memberID) || "held by other work");
        continue;
      }
      if (memberSchedule && !canTakeWork(memberSchedule, memberID, now())) {
        away.set(memberID, awayWords(corpID, memberID) || "its member is offline");
        continue;
      }
      out.push({ memberID, member, professions: professionsOf(member) });
    }
    return out.sort((a, b) => a.memberID - b.memberID);
  }

  // Marks assigned orders whose work is done or gone as done.
  function settle(corpID, typeSet) {
    const done = [];
    for (const order of readOrders(corpID)) {
      if (order.state !== "assigned" || (typeSet && !typeSet.has(order.type))) continue;
      const owner = consumers.get(order.type);
      if (!owner || !owner.finished) continue;
      let finished = false;
      try {
        finished = Boolean(owner.finished(corpID, clone(order)));
      } catch (error) {
        warn(`corp=${corpID} ${order.orderID} finished() failed: ${error.message}`);
      }
      if (!finished) continue;
      drop(corpID, order.orderID);
      release(corpID, order);
      done.push(order.orderID);
    }
    return done;
  }

  // Finished orders closed outside a dispatch (before the producers publish).
  function settleOrders(corporationID, options = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || running.has(corpID)) return [];
    const typeSet = Array.isArray(options.types) && options.types.length ? new Set(options.types.map(String)) : null;
    return settle(corpID, typeSet);
  }

  async function dispatch(corporationID, options = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const out = { done: [], assigned: [], blocked: [] };
    if (!corpID) return out;
    if (running.has(corpID)) return { ...out, skipped: "DISPATCH_RUNNING" };
    running.add(corpID);
    try {
      const typeSet = Array.isArray(options.types) && options.types.length ? new Set(options.types.map(String)) : null;
      out.done = settle(corpID, typeSet);

      const config = settings();
      const nowMs = now();
      const stored = readOrders(corpID);
      const open = stored
        .filter((order) => order.state === "open" && (!typeSet || typeSet.has(order.type)))
        .sort(byScore(nowMs, config));
      const away = new Map();
      const free = freeMembers(corpID, away);

      // Who could take what, asked once per pass: fits.get(orderID) -> Map(memberID -> { cost, data }).
      const fits = new Map();
      const why = new Map(); // orderID -> { text, closeness }: the closest blocked reason a consumer gave
      for (const order of open) {
        const row = new Map();
        fits.set(order.orderID, row);
        const owner = consumers.get(order.type);
        if (!owner) continue;
        for (const entry of free) {
          if (!meetsNeeds(order, entry.member, entry.professions)) continue;
          let fit = null;
          try {
            fit = owner.fit(corpID, clone(order), entry.member);
          } catch (error) {
            warn(`corp=${corpID} ${order.orderID} fit() failed for ${entry.memberID}: ${error.message}`);
          }
          if (!fit) continue;
          if (fit.blocked) {
            const closeness = Number(fit.closeness) || 0;
            const known = why.get(order.orderID);
            if (!known || closeness > known.closeness) why.set(order.orderID, { text: text(fit.blocked), closeness });
            continue;
          }
          row.set(entry.memberID, { cost: Number(fit.cost) || 0, data: fit.data, fallback: fit.fallback === true });
        }
      }

      const freeIDs = new Set(free.map((entry) => entry.memberID));
      const byMember = new Map(free.map((entry) => [entry.memberID, entry]));
      const remaining = new Set(open.map((order) => order.orderID));
      // Open orders a member fits, among those still open this pass.
      const fitsOf = (memberID) => open.filter((order) => remaining.has(order.orderID) && fits.get(order.orderID).has(memberID));
      // Filler own work never holds a member back from real work, nor does
      // work that is everyone's own (ownForAll): only a profession's own work does.
      const hasOwnWork = (entry) => fitsOf(entry.memberID)
        .some((order) => order.priority !== "filler" && !(consumers.get(order.type) || {}).ownForAll &&
          isOwn(order, entry.memberID, entry.professions));
      const blocked = new Map();
      // Running jobs per (load function, member), asked once per pass. A member
      // who takes an order is out of the pass, so a consumer without a load has
      // nothing to separate its members by here.
      const loads = new Map();
      const loadOf = (corp, owner, entry) => {
        if (!owner.load) return 0;
        if (!loads.has(owner.load)) loads.set(owner.load, new Map());
        const known = loads.get(owner.load);
        const key = entry.memberID;
        if (!known.has(key)) {
          let value = 0;
          try {
            value = Number(owner.load(corp, entry.member)) || 0;
          } catch (error) {
            warn(`corp=${corp} load() failed for ${entry.memberID}: ${error.message}`);
          }
          known.set(key, value);
        }
        return known.get(key);
      };

      for (const order of open) {
        const owner = consumers.get(order.type);
        if (!owner) {
          blocked.set(order.orderID, `no consumer for ${order.type}`);
          continue;
        }
        const row = fits.get(order.orderID);
        let candidates = [...row.keys()].filter((memberID) => freeIDs.has(memberID)).map((memberID) => byMember.get(memberID));
        // A member who fits plainly took other work this pass: no fallback
        // (a work trip) is started for what it can do next pass.
        const plainBusy = [...row.entries()].some(([memberID, fit]) => !fit.fallback && !freeIDs.has(memberID));
        if (plainBusy && candidates.some((entry) => row.get(entry.memberID).fallback)) {
          candidates = candidates.filter((entry) => !row.get(entry.memberID).fallback);
          if (!candidates.length) {
            blocked.set(order.orderID, "the member who fits it without travelling took other work this pass");
            continue;
          }
        }
        const fitting = candidates.length;
        // Own work first: a member whose own work is open and fits it takes only that.
        candidates = candidates.filter((entry) => isOwn(order, entry.memberID, entry.professions) || !hasOwnWork(entry));
        if (!candidates.length) {
          // A member who took an order earlier in this pass is busy now, not one who cannot take it.
          blocked.set(order.orderID, fitting ? "every member who fits has its own work waiting"
            : (why.get(order.orderID) || {}).text || noneFree(corpID, order, freeIDs, away));
          continue;
        }
        // How many other open orders each candidate fits (this order is among its fits).
        const flexibility = new Map(candidates.map((entry) => [entry.memberID, fitsOf(entry.memberID).length - 1]));
        // Then the least loaded: the consumer's running-job count when it has
        // one (industry), else none; then memberID.
        const load = new Map(candidates.map((entry) => [entry.memberID, loadOf(corpID, owner, entry)]));
        candidates.sort((a, b) => (row.get(a.memberID).cost - row.get(b.memberID).cost) ||
          (flexibility.get(a.memberID) - flexibility.get(b.memberID)) ||
          (load.get(a.memberID) - load.get(b.memberID)) || (a.memberID - b.memberID));

        let assigned = false;
        let failure = null;
        for (const entry of candidates) {
          const { data } = row.get(entry.memberID);
          const hold = holdFor(owner, corpID, order, entry.member, data);
          if (ledger) {
            const claimed = ledger.claim(corpID, entry.memberID, hold);
            if (!claimed || !claimed.success) {
              // Taken by something else since the pass began: no longer free.
              freeIDs.delete(entry.memberID);
              continue;
            }
          }
          const result = await startOn(corpID, owner, order, entry, data, hold, nowMs, config);
          if (result.success) {
            freeIDs.delete(entry.memberID);
            remaining.delete(order.orderID);
            out.assigned.push({ orderID: order.orderID, memberID: entry.memberID, ref: result.ref });
            assigned = true;
          } else {
            failure = result.errorMsg;
            // The failure was the member's (its install refused, no stand-in
            // session): its turn is over for this pass, and the order goes to
            // the next candidate.
            if (result.memberTurnOver) {
              freeIDs.delete(entry.memberID);
              continue;
            }
          }
          // One start per order per pass: a failure is about the order more often than the member.
          break;
        }
        if (!assigned) blocked.set(order.orderID, failure ? `could not start: ${failure}` : "no free member who fits");
      }

      for (const [orderID, reason] of blocked) out.blocked.push({ orderID, blockedBy: reason });
      // A pass limited to some types keeps the last reasons for the others.
      const before = lastPass.get(corpID);
      if (typeSet && before) {
        const typeOf = new Map(stored.map((order) => [order.orderID, order.type]));
        for (const [orderID, reason] of before.blocked) {
          if (!blocked.has(orderID) && typeOf.has(orderID) && !typeSet.has(typeOf.get(orderID))) blocked.set(orderID, reason);
        }
      }
      // The window's view (3.12): every order sorted once per pass, so a page
      // read is a slice of this, not a read of the store.
      const viewMs = now();
      // Only the fields the view reads are kept, not the orders' payloads.
      lastPass.set(corpID, {
        atMs: nowMs, blocked, sorted: viewSort(readOrders(corpID).map(viewOf), viewMs, config), medians: medians(corpID, viewMs),
      });
      if (!typeSet) digest(corpID, open, remaining, blocked, nowMs);
      return out;
    } finally {
      running.delete(corpID);
    }
  }

  // One INFO line per corp per digestMs (not per order): what is still open by
  // type, the three most common blocked reasons, and the oldest wait. Log only.
  const digestAt = new Map();
  function digest(corpID, open, remaining, blocked, nowMs) {
    const every = Number.isFinite(Number(deps.digestMs)) && deps.digestMs !== null && deps.digestMs !== undefined ? Number(deps.digestMs) : DIGEST_EVERY_MS;
    const last = digestAt.get(corpID);
    if (last !== undefined && nowMs - last < every) return;
    digestAt.set(corpID, nowMs);
    const byType = new Map();
    const reasons = new Map();
    let oldestMs = 0;
    let count = 0;
    for (const order of open) {
      if (!remaining.has(order.orderID)) continue;
      count += 1;
      byType.set(order.type, (byType.get(order.type) || 0) + 1);
      if (order.priority !== "filler") oldestMs = Math.max(oldestMs, nowMs - (Number(order.readySinceMs) || nowMs));
      const reason = blocked.get(order.orderID);
      if (reason) {
        const key = String(reason).replace(/ \(back ~\d\d:\d\d\)$/, "");
        reasons.set(key, (reasons.get(key) || 0) + 1);
      }
    }
    if (!count) return;
    const types = [...byType.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([type, n]) => `${type} ${n}`).join(", ");
    const top = [...reasons.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3)
      .map(([reason, n]) => `${n}x ${reason}`).join("; ") || "none";
    info(`corp=${corpID} digest: open ${count} (${types}); top blocked: ${top}; oldest wait ${waitWords(Math.floor(oldestMs / MINUTE_MS))}`);
  }

  // freeIDs: the members still free at this point of the pass.
  function noneFree(corpID, order, freeIDs, away = new Map()) {
    const needs = order.needs || {};
    if (needs.onlyMemberID) {
      if (freeIDs.has(needs.onlyMemberID)) return "its member cannot take it";
      // Not free at the start of the pass: offline / undocked / held. Else it took other work in this pass.
      return away.get(needs.onlyMemberID) || heldWords(corpID, needs.onlyMemberID) || "its member took other work this pass";
    }
    const roles = needs.roles && needs.roles.length ? needs.roles : (consumers.get(order.type) || {}).roles || [];
    return roles.length ? `no free ${roles.join(" or ")} can take it` : "no free member can take it";
  }

  function holdFor(owner, corpID, order, member, data) {
    let hold = null;
    if (owner.hold) {
      try {
        hold = owner.hold(corpID, clone(order), member, data);
      } catch (error) {
        warn(`corp=${corpID} ${order.orderID} hold() failed: ${error.message}`);
      }
    }
    return {
      kind: hold && LEDGER_KIND_SET.has(hold.kind) ? hold.kind : owner.kind,
      ref: String((hold && hold.ref) || order.orderID),
      label: text((hold && hold.label) || order.label),
    };
  }

  // Saves the order as assigned before start() (so a producer's publish never
  // cancels it mid-start), then starts. A failure puts it back open and lets
  // the member go. The order is read again first: an earlier start in this pass
  // awaited, and meanwhile a publish may have cancelled or changed it, or
  // another queue over the same table assigned it.
  async function startOn(corpID, owner, snapshot, entry, data, hold, nowMs, config) {
    const letGo = () => {
      if (ledger) ledger.release(corpID, entry.memberID, hold.ref);
    };
    const order = readOrder(corpID, snapshot.orderID);
    if (!order || order.state !== "open") {
      letGo();
      return { success: false, errorMsg: "ORDER_GONE" };
    }
    const assigned = {
      ...order,
      state: "assigned",
      memberID: entry.memberID,
      assignedAtMs: nowMs,
      ref: null,
      hold: { kind: hold.kind, ref: hold.ref },
    };
    if (!save(corpID, assigned)) {
      letGo();
      return { success: false, errorMsg: "ORDER_NOT_SAVED" };
    }
    let result = null;
    try {
      result = await owner.start(corpID, clone(order), entry.member, data);
    } catch (error) {
      result = { success: false, errorMsg: error.message };
    }
    if (!result || result.success !== true) {
      // Back to open, unless the producer cancelled it meanwhile (then it stays gone).
      if (readOrder(corpID, order.orderID)) save(corpID, order);
      letGo();
      return { success: false, errorMsg: (result && result.errorMsg) || "START_FAILED", memberTurnOver: Boolean(result && result.memberTurnOver) };
    }
    assigned.ref = result.ref ? String(result.ref) : null;
    if (!save(corpID, assigned)) warn(`corp=${corpID} ${order.orderID} started but its ref ${assigned.ref} was not saved`);
    recordWait(corpID, assigned);
    const parts = scoreParts(order, nowMs, config);
    info(`corp=${corpID} ${order.orderID} -> member ${entry.memberID} waited ${Math.round(parts.waitedMin)} min score ${Math.round(parts.score)}`);
    return { success: true, ref: assigned.ref };
  }

  function row(order, nowMs, config, blocked) {
    const parts = scoreParts(order, nowMs, config);
    return {
      orderID: order.orderID,
      type: order.type,
      producer: order.producer,
      label: order.label,
      priority: order.priority,
      reason: order.reason || null,
      state: order.state,
      headStartMin: parts.headStartMin,
      waitedMin: Math.floor(parts.waitedMin),
      score: Math.round(parts.score),
      readySinceMs: order.readySinceMs,
      memberID: order.state === "assigned" ? order.memberID : null,
      ref: order.ref || null,
      blockedBy: order.state === "open" ? (blocked && blocked.get(order.orderID)) || null : null,
    };
  }

  // The nav badge: open real work (filler, such as sale builds, is left out of
  // both the count and the oldest wait), taken orders, and the oldest wait.
  function summaryOf(orders, nowMs) {
    const out = { open: 0, assigned: 0, oldestWaitMin: 0 };
    for (const order of orders) {
      if (order.state === "assigned") out.assigned += 1;
      else if (order.priority !== "filler") {
        out.open += 1;
        out.oldestWaitMin = Math.max(out.oldestWaitMin, Math.floor(Math.max(0, nowMs - Number(order.readySinceMs)) / MINUTE_MS));
      }
    }
    return out;
  }

  // The orders the window shows, sorted: the last pass's view, or the store
  // before the first pass and once that view is older than VIEW_MAX_AGE_MS.
  function viewOrders(corpID, nowMs, config) {
    const pass = lastPass.get(corpID);
    if (pass && pass.sorted && nowMs - pass.atMs <= VIEW_MAX_AGE_MS) return pass.sorted;
    return viewSort(readOrders(corpID), nowMs, config);
  }

  // The badge counts what the Work Queue page lists, with waits as of now.
  function summary(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const nowMs = now();
    return corpID ? summaryOf(viewOrders(corpID, nowMs, settings()), nowMs) : summaryOf([], 0);
  }

  // Open orders before assigned ones, best score first: the window's order.
  function viewSort(orders, nowMs, config) {
    const sorter = byScore(nowMs, config);
    return orders.sort((a, b) => (a.state === b.state ? 0 : a.state === "open" ? -1 : 1) || sorter(a, b));
  }

  // For the window (3.10, 3.11): every order with its score as parts, best
  // first (open orders before assigned ones), who has it or why nobody could
  // take it in the last pass, counts, and the median wait per type over 24 h.
  function describe(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return { orders: [], counts: { byState: {}, byType: {} }, medians: {}, summary: summary(0), lastPassMs: null };
    const nowMs = now();
    const config = settings();
    const pass = lastPass.get(corpID) || null;
    const orders = viewSort(readOrders(corpID), nowMs, config);
    const counts = { byState: {}, byType: {} };
    for (const order of orders) {
      counts.byState[order.state] = (counts.byState[order.state] || 0) + 1;
      counts.byType[order.type] = (counts.byType[order.type] || 0) + 1;
    }
    return {
      orders: orders.map((order) => row(order, nowMs, config, pass && pass.blocked)),
      counts,
      medians: medians(corpID, nowMs),
      summary: summaryOf(orders, nowMs),
      lastPassMs: pass ? pass.atMs : null,
    };
  }

  // One page for the window's Work Queue page (3.12): a slice of the orders the
  // last dispatch pass sorted (the store is read only before the first pass), cut
  // to `filter` (open | assigned | blocked | all) and `type`. Waits are as of
  // now; orders published since that pass show after the next one. Counts cover
  // the whole queue (byState.all and .blocked too) for the filter buttons; a
  // filtered type is counted even at 0 so its button stays. Rows are short
  // strings and numbers only.
  function page(corporationID, options = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const nowMs = now();
    const config = settings();
    const pass = corpID ? lastPass.get(corpID) : null;
    const orders = corpID ? viewOrders(corpID, nowMs, config) : [];
    const filter = ["open", "assigned", "blocked"].includes(options.filter) ? options.filter : "all";
    const type = typeof options.type === "string" && /^[a-z][a-z0-9_-]{0,23}$/.test(options.type) ? options.type : null;
    const size = Math.max(1, Math.min(PAGE_MAX, toPositiveInt(options.limit, PAGE_DEFAULT)));
    const counts = { byState: { all: orders.length, open: 0, assigned: 0, blocked: 0, filler: 0 }, byType: type ? { [type]: 0 } : {} };
    const kept = [];
    for (const order of orders) {
      // Filler is never blocked: it waits, by design, until a member has nothing else.
      const blocked = Boolean(order.state === "open" && order.priority !== "filler" && pass && pass.blocked.get(order.orderID));
      counts.byState[order.state] += 1;
      if (blocked) counts.byState.blocked += 1;
      if (order.state === "open" && order.priority === "filler") counts.byState.filler += 1;
      counts.byType[order.type] = (counts.byType[order.type] || 0) + 1;
      if ((!type || order.type === type) && (filter === "all" || (filter === "blocked" ? blocked : order.state === filter))) kept.push(order);
    }
    const lastPage = Math.max(0, Math.floor((kept.length - 1) / size) * size);
    const offset = Math.max(0, Math.min(Math.floor(Math.max(0, Math.trunc(Number(options.offset) || 0)) / size) * size, lastPage));
    const slice = kept.slice(offset, offset + size).map((order) => row(order, nowMs, config, pass && pass.blocked));
    let nameOf = () => null;
    if (memberName) {
      nameOf = (memberID) => {
        try {
          return memberName(memberID);
        } catch (_) {
          return null;
        }
      };
    } else if (slice.some((order) => order.memberID)) {
      try {
        const names = new Map((readMembers(corpID) || []).map((member) => [Number(member.memberID), member.name]));
        nameOf = (memberID) => names.get(memberID);
      } catch (_) {
        // The member's ID stands in for its name.
      }
    }
    const rows = slice.map((order) => {
      const out = {
        orderID: text(order.orderID), type: order.type, state: order.state, label: text(order.label), priority: order.priority,
        headStartMin: order.headStartMin, waitedMin: order.waitedMin, words: scoreWords(order), reason: text(order.reason),
      };
      const filler = order.priority === "filler";
      if (filler && order.state === "open") out.words += " \u00b7 done when a member has nothing else";
      if (order.memberID) out.member = text(nameOf(Number(order.memberID)) || order.memberID);
      if (order.blockedBy && !filler) out.blockedBy = text(order.blockedBy);
      return out;
    });
    const waits = (pass && pass.medians) || (corpID ? medians(corpID, nowMs) : {});
    // The filter buttons as [key, label with its count], ready to draw.
    const chips = {
      // Open counts filler too (listed last by score) and names it: "Open 14 (3 filler)".
      states: PAGE_STATES.map(([key, word]) => [key, `${word} ${counts.byState[key]}` +
        (key === "open" && counts.byState.filler ? ` (${counts.byState.filler} filler)` : "")]),
      types: [["", `All types ${orders.length}`]]
        .concat(Object.keys(counts.byType).sort().map((key) => [key, `${typeWord(key)} ${counts.byType[key]}`])),
    };
    return {
      counts, chips, rows, total: kept.length, offset, limit: size, medians: waits,
      medianWords: Object.keys(waits).sort().map((key) => `${key} ${waitWords(waits[key])}`).join(", "),
      rule: ruleText(config.headStart),
    };
  }

  function get(corporationID, orderID) {
    const corpID = toPositiveInt(corporationID, 0);
    return corpID && orderID ? clone(readOrder(corpID, String(orderID))) : null;
  }

  function list(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    return corpID ? readOrders(corpID).map(clone) : [];
  }

  return Object.freeze({ consumer, describe, dispatch, get, list, medians, page, publish, score, scoreParts, settings, settle: settleOrders, summary });
}

// The running queue, for lib/luCommandBridge.js and the GetCorp badge (set by lib/wiring.js).
let activeQueue = null;
function setActiveWorkQueue(queue) {
  activeQueue = queue || null;
}
function getActiveWorkQueue() {
  return activeQueue;
}

module.exports = {
  DEFAULT_HEAD_START,
  FILLER_HEAD_START,
  KIND_OF_TYPE,
  PLANNING_TABLE,
  PRIORITIES,
  createWorkQueue,
  ruleText,
  scoreWords,
  waitWords,
  getActiveWorkQueue,
  professionsOf,
  setActiveWorkQueue,
};
