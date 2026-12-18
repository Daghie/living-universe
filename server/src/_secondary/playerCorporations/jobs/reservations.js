"use strict";

// Batch reservations (step 2 spec, "Race between batches"): one keyed step per
// batch claims everything it needs at once (the inputs, the blueprint's runs,
// the member), or nothing. Kept in the planning table at
// /reservations/<corpID>/<encoded batch key>, written before the member acts,
// so a restart sees the claim and never claims the same batch, inputs or
// member twice.
//
// A reservation lives from the claim until the job is delivered (or the claim
// is given up). After the install eve.js counts the job's output as incoming
// stock and the plan no longer asks for that batch; the claim keeps holding the
// batch key and the blueprint until delivery.
//
// claim({ corporationID, job, memberID, board }) re-checks the job against the
// board it was read from: the job must be listed READY there. The board is
// derived with every current reservation, so a READY job's inputs are free.
//
// The member is held in the member ledger (lib/members/memberLedger, kind
// "install", ref "install:<key>") only while the claim is in stage "claimed" or
// "installing" (install, wait, deliver: work plan 3.7). Once the stage is
// "installed" the job runs by itself, the ledger hold is let go, and the member
// is free for other work; delivery takes its own short "deliver" hold through
// the ledger (lib/jobs/industryWorker). The ledger claim is written first.
// When the ledger refuses, its real reason is passed on: MEMBER_HAS_JOB when
// the holder is another industry claim, else MEMBER_BUSY with the holder.
//
// Work trips (work queue phase 2, P2-1b): a claim made on a work trip's
// arrival passes heldBy (the trip's ledger ref) and standAt (the station the
// member stands at for the install). The trip already holds the member, so no
// install hold is taken or let go, and the claim is not reported to the
// ledger (the trip is); standAt is kept with the claim, so a restart installs
// from where the member stood.

const { createMemberLedger } = require("../members/memberLedger");

const PLANNING_TABLE = "playerCorpPlanning";

// The stages in which a claim keeps its member busy; "installed" waits on its own.
const OCCUPYING_STAGES = new Set(["claimed", "installing"]);
const occupies = (entry) => Boolean(entry) && OCCUPYING_STAGES.has(entry.stage);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function encodeKey(key) {
  return encodeURIComponent(String(key)).replace(/\./g, "%2E");
}

function createReservations(deps = {}) {
  const repo = deps.repo || null;
  const table = deps.table || PLANNING_TABLE;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // The member ledger; one of its own over the same table when none is given.
  const ledger = deps.ledger || createMemberLedger({ repo, table, now, log });
  // corporationID -> Map<key, reservation>; the table is the source after a restart.
  const byCorp = new Map();

  function load(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (byCorp.has(corpID)) return byCorp.get(corpID);
    const map = new Map();
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/reservations/${corpID}`);
        const data = result && result.success === true && result.data && typeof result.data === "object" ? result.data : {};
        for (const value of Object.values(data)) {
          if (value && value.key) map.set(String(value.key), value);
        }
      } catch (error) {
        if (log) log.warn(`[jobs] reservations unreadable corp=${corpID}: ${error.message}`);
      }
    }
    byCorp.set(corpID, map);
    return map;
  }

  function list(corporationID) {
    return [...load(corporationID).values()];
  }

  // Every claim a member installed, running ones included.
  function claimsOf(corporationID, memberID) {
    const id = toPositiveInt(memberID, 0);
    return list(corporationID).filter((entry) => toPositiveInt(entry.memberID, 0) === id);
  }

  // The member's claim: the one occupying it (claimed, installing) first, else
  // a running one. Whether the member is busy is the ledger's question, not this.
  function heldBy(corporationID, memberID) {
    const mine = claimsOf(corporationID, memberID);
    return mine.find(occupies) || mine[0] || null;
  }

  const refOf = (key) => `install:${key}`;

  // Holds the member in the ledger before the claim is saved; let go again
  // when the claim is not saved. heldBy: a work trip holds the member already.
  function hold(corpID, member, key, label, save, heldBy = null) {
    if (heldBy) {
      const holder = ledger.holder(corpID, member);
      if (!holder || holder.ref !== String(heldBy)) return { success: false, errorMsg: "MEMBER_BUSY", ...(holder ? { holder } : {}) };
      return save();
    }
    const held = ledger.claim(corpID, member, { kind: "install", ref: refOf(key), label });
    if (!held.success) {
      if (held.errorMsg !== "MEMBER_BUSY") return { success: false, errorMsg: "JOB_CLAIM_NOT_SAVED", detail: held.detail || held.errorMsg };
      // The ledger's real reason: an industry job, or whatever else holds the member.
      const holder = held.holder || null;
      if (holder && holder.kind === "install") return { success: false, errorMsg: "MEMBER_HAS_JOB", holder };
      return { success: false, errorMsg: "MEMBER_BUSY", ...(holder ? { holder, detail: `member is busy: ${holder.kind}` } : {}) };
    }
    const saved = save();
    if (saved.success) return saved;
    ledger.release(corpID, member, refOf(key));
    return { success: false, errorMsg: "JOB_CLAIM_NOT_SAVED", detail: saved.errorMsg };
  }

  function persist(corpID, key, value) {
    if (!repo) return { success: true };
    const path = `/reservations/${corpID}/${encodeKey(key)}`;
    try {
      const result = value === null ? repo.remove(table, path) : repo.write(table, path, value);
      if (result && result.success === false && value !== null) return result;
      return { success: true };
    } catch (error) {
      return { success: false, errorMsg: error.message };
    }
  }

  // The fields a work trip's claim carries (heldBy, standAt).
  const tripFields = (heldBy, standAt) => ({
    ...(heldBy ? { tripRef: String(heldBy) } : {}),
    ...(toPositiveInt(standAt, 0) ? { standAt: toPositiveInt(standAt, 0) } : {}),
  });

  function claim({ corporationID, job, memberID, board, heldBy = null, standAt = 0 } = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const member = toPositiveInt(memberID, 0);
    if (!corpID || !member || !job || !job.key) return { success: false, errorMsg: "JOB_CLAIM_INVALID" };
    const map = load(corpID);
    if (map.has(job.key)) return { success: false, errorMsg: "JOB_ALREADY_CLAIMED" };
    const listed = board && Array.isArray(board.jobs) ? board.jobs.find((entry) => entry.key === job.key) : null;
    if (!listed || listed.status !== "ready") return { success: false, errorMsg: "JOB_NOT_READY" };
    const items = {};
    for (const line of listed.inputs || []) items[line.typeID] = (items[line.typeID] || 0) + line.quantity;
    const reservation = {
      key: listed.key,
      nodeKey: listed.nodeKey,
      goalID: listed.goalID,
      kind: listed.kind,
      typeID: listed.typeID,
      runs: listed.runs,
      // Copy and invention batches (step 3) carry their activity and what
      // raw's request needs beyond a manufacturing one.
      ...(listed.activityID && listed.activityID !== 1 ? { activityID: listed.activityID } : {}),
      ...(listed.licensedRuns ? { licensedRuns: listed.licensedRuns } : {}),
      ...(listed.productTypeID ? { productTypeID: listed.productTypeID } : {}),
      ...(listed.decryptorTypeID ? { decryptorTypeID: listed.decryptorTypeID } : {}),
      // A copy job for builds (industry blueprints plan): its runs are fitted
      // to its installer at install (lib/jobs/industryWorker).
      ...(listed.copyFor ? { copyFor: { ...listed.copyFor } } : {}),
      // A goal copy (owner 2 Dec): the goal it serves, so the installer's 24 h
      // cut and the copying page's state can tell it from a build's copy.
      ...(listed.copyGoal ? { copyGoal: { ...listed.copyGoal } } : {}),
      // A build-shortfall copy past the cap (owner 8 Dec): the Copying page
      // shows it as its own hint, so the claim keeps the flag.
      ...(listed.exception ? { exception: true } : {}),
      // Step 11a: the station the batch is built at (kept with the claim).
      ...(listed.stationID ? { stationID: listed.stationID } : {}),
      blueprintItemID: listed.blueprint ? listed.blueprint.itemID : null,
      blueprintTypeID: listed.blueprint ? listed.blueprint.typeID : null,
      items,
      memberID: member,
      claimedAtMs: now(),
      stage: "claimed",
      ...tripFields(heldBy, standAt),
    };
    const saved = hold(corpID, member, listed.key, `Industry job ${listed.key}`, () => persist(corpID, listed.key, reservation), heldBy);
    if (!saved.success) return saved;
    map.set(listed.key, reservation);
    return { success: true, data: reservation };
  }

  // A claim for work that is not on the board (research and copying on a
  // corp blueprint): entry { key, nodeKey, kind, activityID, typeID, runs,
  // licensedRuns, blueprintItemID, blueprintTypeID }, held by one member.
  function reserve({ corporationID, entry, memberID, heldBy = null, standAt = 0 } = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const member = toPositiveInt(memberID, 0);
    if (!corpID || !member || !entry || !entry.key) return { success: false, errorMsg: "JOB_CLAIM_INVALID" };
    const map = load(corpID);
    if (map.has(entry.key)) return { success: false, errorMsg: "JOB_ALREADY_CLAIMED" };
    const blueprintItemID = toPositiveInt(entry.blueprintItemID, 0);
    if (blueprintItemID && list(corpID).some((other) => toPositiveInt(other.blueprintItemID, 0) === blueprintItemID)) {
      return { success: false, errorMsg: "JOB_BLUEPRINT_CLAIMED" };
    }
    // items: what the claim holds back from the board (a sale job's inputs).
    const reservation = { ...entry, items: { ...(entry.items || {}) }, memberID: member, claimedAtMs: now(), stage: "claimed", ...tripFields(heldBy, standAt) };
    const saved = hold(corpID, member, entry.key, `Industry job ${entry.key}`, () => persist(corpID, entry.key, reservation), heldBy);
    if (!saved.success) return saved;
    map.set(entry.key, reservation);
    return { success: true, data: reservation };
  }

  // go1q 36 F2: a claim for a job the corp already owns but no claim holds (an
  // install whose settlement completed after its claim was dropped). Saved at
  // "installed": the job runs by itself, so no member is held. Refuses when the
  // key, the job or its blueprint is already claimed, so a repeated scan is a
  // no-op and nothing can be delivered (or paid) twice.
  function adopt({ corporationID, entry } = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const jobID = toPositiveInt(entry && entry.jobID, 0);
    if (!corpID || !entry || !entry.key || !jobID) return { success: false, errorMsg: "JOB_CLAIM_INVALID" };
    const map = load(corpID);
    const blueprintItemID = toPositiveInt(entry.blueprintItemID, 0);
    const clash = map.has(entry.key) || list(corpID).some((other) =>
      toPositiveInt(other.jobID, 0) === jobID ||
      (blueprintItemID && toPositiveInt(other.blueprintItemID, 0) === blueprintItemID));
    if (clash) return { success: false, errorMsg: "JOB_ALREADY_CLAIMED" };
    const reservation = { ...entry, items: { ...(entry.items || {}) }, jobID, memberID: toPositiveInt(entry.memberID, 0) || null,
      stage: "installed", adoptedAtMs: now() };
    const saved = persist(corpID, reservation.key, reservation);
    if (!saved.success) return { success: false, errorMsg: "JOB_CLAIM_NOT_SAVED", detail: saved.errorMsg };
    map.set(reservation.key, reservation);
    return { success: true, data: reservation };
  }

  // Records progress on a claim (e.g. { stage: "installing", jobID }), saved
  // before the member's next step.
  function update(corporationID, key, fields = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const map = load(corpID);
    const current = map.get(String(key));
    if (!current) return { success: false, errorMsg: "JOB_NOT_CLAIMED" };
    const next = { ...current, ...fields, key: current.key, updatedAtMs: now() };
    const saved = persist(corpID, current.key, next);
    if (!saved.success) return { success: false, errorMsg: "JOB_CLAIM_NOT_SAVED", detail: saved.errorMsg };
    map.set(current.key, next);
    // Installed: the job runs by itself, the member is free again.
    if (!occupies(next)) {
      const freed = ledger.release(corpID, next.memberID, refOf(next.key));
      if (!freed.success && log) log.warn(`[jobs] corp=${corpID} member=${next.memberID} install hold not released: ${freed.errorMsg}`);
    }
    return { success: true, data: next };
  }

  function release(corporationID, key) {
    const corpID = toPositiveInt(corporationID, 0);
    const map = load(corpID);
    if (!map.has(String(key))) return { success: true, data: { released: false } };
    const current = map.get(String(key));
    const saved = persist(corpID, String(key), null);
    if (!saved.success) return { success: false, errorMsg: "JOB_RELEASE_NOT_SAVED", detail: saved.errorMsg };
    map.delete(String(key));
    ledger.release(corpID, current.memberID, refOf(current.key));
    return { success: true, data: { released: true } };
  }

  // The members the claims hold, for the ledger's reconcile (a work trip's
  // claim is held by the trip, which reports itself).
  function active(corporationID) {
    return list(corporationID).filter((entry) => occupies(entry) && !entry.tripRef).map((entry) => ({
      memberID: toPositiveInt(entry.memberID, 0), kind: "install", ref: refOf(entry.key), label: `Industry job ${entry.key}`,
    }));
  }

  // "deliver" holds are claimed and released inside one pass and reported by no
  // one, so reconcile lets go of one a crash left behind.
  ledger.registerSource("reservations", active, ["install", "deliver"]);

  return Object.freeze({ active, adopt, claim, claimsOf, heldBy, ledger, list, release, reserve, update });
}

module.exports = { createReservations, encodeKey, occupies };
