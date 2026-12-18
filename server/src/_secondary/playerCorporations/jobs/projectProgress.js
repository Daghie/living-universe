"use strict";

// Corporation Projects progress from members' work (step 2 build plan,
// phase 5), through raw eve.js's own project code (services/corporation):
//
//   Deliver item   A member moves packaged units of the type from the HQ
//                  office's divisions into its Projects hangar (flag 184),
//                  as invbroker does for a player: raw's assertGoalDelivery
//                  checks the move, itemStore.moveItemToLocationIdempotent
//                  moves it (keyed), and corpGoalDeliveries.creditGoalDelivery
//                  credits the member, sends the notices and settles rewards.
//   Manufacture    When a member delivers a manufacturing job of the
//                  project's type built for that project, raw's
//                  corpGoalsState.recordGoalContribution credits the units and
//                  corpGoalNotices publishes the notices, as creditGoalDelivery
//                  does. Raw does not credit manufacturing projects itself.
//                  Like creditGoalDelivery, a project whose reward ISK is still
//                  being reserved takes no credit (the job's credit is held and
//                  resume() retries it), and completing a funded project
//                  settles its funding (corpGoalFunding.settleAsync).
//
// Manufacturing v2 uses the goal owner's atomic work receipts. The delivery
// path below remains the author's unfinished aggregate-counter protocol.

const { decodeContributionConfig, interpretConfiguration } = require("../planner/projectGoals");

const FLAG_PROJECTS = 184;
const SHIP_CATEGORY_ID = 6;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function encodeKey(key) {
  return encodeURIComponent(String(key)).replace(/\./g, "%2E");
}

function createProjectProgress(deps = {}) {
  const { goals, notices, deliveries, funding, itemStore, listProjectGoals, getOffice, divisionFlags } = deps;
  for (const [name, value] of Object.entries({ goals, notices, deliveries, funding, itemStore, listProjectGoals, getOffice, divisionFlags })) {
    if (typeof value !== "function") throw new TypeError(`createProjectProgress requires ${name}`);
  }
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const stats = { delivered: 0, credited: 0, held: 0 };

  function warn(message) {
    if (log) log.warn(`[projects] ${message}`);
  }

  function readRecord(corporationID, key) {
    if (!repo) return null;
    try {
      const result = repo.read(table, `/progress/${corporationID}/${encodeKey(key)}`);
      return result && result.success && result.data && result.data.key ? result.data : null;
    } catch (_) {
      return null;
    }
  }

  function writeRecord(corporationID, key, value) {
    if (!repo) return true;
    try {
      const path = `/progress/${corporationID}/${encodeKey(key)}`;
      const result = value ? repo.write(table, path, value) : repo.remove(table, path);
      return !(result && result.success === false);
    } catch (error) {
      warn(`record ${key} not saved: ${error.message}`);
      return false;
    }
  }

  function memberProgress(goalID, characterID) {
    const goal = goals().getGoal(goalID);
    const contributor = goal && goal.contributors && goal.contributors[String(characterID)];
    return Number(contributor && contributor.progress) || 0;
  }

  // The notices raw's creditGoalDelivery sends for a credit, and its
  // settlement of a funded project that completed.
  function publish(result, characterID) {
    const updated = result.data.goal;
    notices().publishContributed(updated, characterID, result.data.previousProgress, result.data.currentProgress);
    notices().publishProgressed(updated);
    if (result.data.completed) {
      notices().publishCompleted(updated);
      if (updated.funding) {
        Promise.resolve()
          .then(() => funding().settleAsync(updated.goalID))
          .catch((error) => warn(`goal ${updated.goalID} funding not settled: ${error && error.message}`));
      }
    }
  }

  // raw's creditGoalDelivery skips a project whose reward ISK is still being
  // reserved: if the reservation fails the project is deleted.
  function fundingReserving(goalID) {
    const goal = goals().getGoal(goalID);
    return Boolean(goal && goal.funding && goal.funding.state === "reserving");
  }

  // Manufacturing protocol v2. The durable Native evidence port is a fixed
  // owner dependency; neither a reservation nor this planning row creates it.
  const manufacturedEvidence = typeof deps.manufacturedEvidence === "function" ? deps.manufacturedEvidence : null;
  const manufacturingCalls = new Set();
  const manufacturingResult = (status, credited = 0, retryOwned = false, errorMsg = null, extra = {}) =>
    ({ status, credited, retryOwned, ...(errorMsg ? { errorMsg } : {}), ...extra });
  const whole = value => Number.isSafeInteger(value) && value > 0;
  const object = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
  const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  const detached = value => JSON.parse(JSON.stringify(value));
  const progressPath = (corpID, key) => `/progress/${corpID}/${encodeKey(key)}`;

  function planningRead(corpID, key, persisted = false) {
    const method = persisted ? "readPersisted" : "read";
    if (!repo || typeof repo[method] !== "function") return { errorMsg: "PROJECT_PLANNING_READ_UNSUPPORTED" };
    try {
      const read = repo[method](table, key === null ? `/progress/${corpID}` : progressPath(corpID, key));
      if (read && read.success === true && object(read.data)) return { found: true, data: read.data };
      if (read && read.success === false && read.errorMsg === "ENTRY_NOT_FOUND") return { found: false };
      return { errorMsg: read && read.errorMsg || "PROJECT_PLANNING_READ_FAILED" };
    } catch (error) { return { errorMsg: error.message || "PROJECT_PLANNING_READ_FAILED" }; }
  }

  function planningKick() {
    if (!repo || typeof repo.flushTableAsync !== "function") return "PROJECT_PLANNING_FLUSH_UNSUPPORTED";
    try {
      const result = repo.flushTableAsync(table, { queue: true, syncFallback: false, budgeted: true });
      return result && result.success === true ? null : result && result.errorMsg || "PROJECT_PLANNING_FLUSH_PENDING";
    } catch (error) { return error.message || "PROJECT_PLANNING_FLUSH_PENDING"; }
  }

  function planningWrite(corpID, key, row) {
    if (!repo || typeof repo.write !== "function") return false;
    try { return repo.write(table, progressPath(corpID, key), detached(row))?.success === true; }
    catch (error) { warn(`manufacturing ${key} not saved: ${error.message}`); return false; }
  }

  function legacyMatches(rows, request) {
    for (const [encoded, row] of Object.entries(rows || {})) {
      let storedKey;
      try { storedKey = decodeURIComponent(encoded); } catch (_) { storedKey = encoded; }
      // Both the persisted path and DTO can carry legacy identity. A malformed
      // DTO must not hide a matching path and admit the same work afresh.
      const keys = [storedKey, object(row) && typeof row.key === "string" ? row.key : ""];
      for (const key of keys) {
        if (!key.startsWith("made:") || key.startsWith("made:v2:")) continue;
        const match = /^made:(.*):([^:]*)$/.exec(key);
        if (!match) continue;
        const id = Number(match[2]);
        if (whole(id) ? id === request.jobID : match[1] === request.jobKey.replace(/\//g, "_")) return true;
      }
    }
    return false;
  }

  function manufacturingRequest(input) {
    // Copy scalar data before any callback-bearing owner reads. Accessors are
    // not a transport for manufacturing identities.
    if (!object(input)) return null;
    const scalar = (source, key) => {
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
    };
    const job = scalar(input, "job");
    if (!object(job)) return null;
    const request = { corporationID: scalar(input, "corporationID"), characterID: scalar(input, "characterID"),
      jobID: scalar(job, "jobID"), jobKey: scalar(job, "key"), goalID: scalar(job, "goalID"),
      nodeKey: scalar(job, "nodeKey"), typeID: scalar(job, "typeID"), units: scalar(job, "units") };
    const deliveryReceiptID = scalar(job, "deliveryReceiptID");
    if (!whole(request.corporationID) || !whole(request.characterID) || !whole(request.jobID) ||
        typeof request.jobKey !== "string" || !request.jobKey || !whole(request.typeID) || request.units != null && !whole(request.units) ||
        request.goalID != null && (typeof request.goalID !== "string" || !request.goalID) ||
        request.nodeKey != null && typeof request.nodeKey !== "string" ||
        deliveryReceiptID != null && (typeof deliveryReceiptID !== "string" || !deliveryReceiptID)) return null;
    request.goalID = request.goalID || null;
    request.nodeKey = request.nodeKey || null;
    if (deliveryReceiptID != null) request.deliveryReceiptID = deliveryReceiptID;
    return Object.freeze(request);
  }

  function nativeDelivery(request) {
    if (!manufacturedEvidence) return { errorMsg: "PROJECT_MANUFACTURED_EVIDENCE_UNSUPPORTED" };
    let evidence;
    try { evidence = manufacturedEvidence(request.jobID); }
    catch (error) { return { errorMsg: error.message || "PROJECT_MANUFACTURED_EVIDENCE_FAILED" }; }
    if (!evidence || evidence.success !== true) return { errorMsg: evidence && evidence.errorMsg || "PROJECT_MANUFACTURED_EVIDENCE_FAILED" };
    if (evidence.found !== true) return { errorMsg: "PROJECT_MANUFACTURED_EVIDENCE_ABSENT" };
    if (evidence.durable !== true) return { errorMsg: "PROJECT_MANUFACTURED_EVIDENCE_PENDING" };
    const data = evidence.data;
    if (!object(data) || data.jobID !== request.jobID || data.ownerID !== request.corporationID ||
        data.installerID !== request.characterID || data.productTypeID !== request.typeID || !whole(data.quantity) ||
        request.units != null && data.quantity !== request.units ||
        typeof data.deliveryReceiptID !== "string" || !data.deliveryReceiptID ||
        request.deliveryReceiptID != null && request.deliveryReceiptID !== data.deliveryReceiptID) {
      return { errorMsg: "PROJECT_MANUFACTURED_EVIDENCE_CONFLICT" };
    }
    return { data: { jobID: data.jobID, ownerID: data.ownerID, installerID: data.installerID,
      productTypeID: data.productTypeID, quantity: data.quantity, deliveryReceiptID: data.deliveryReceiptID } };
  }

  function validManufacturingRow(row, corpID, key) {
    if (!object(row) || row.protocol !== 2 || row.key !== key || !object(row.intent) || !object(row.intent.native)) return false;
    const intent = row.intent, native = intent.native;
    return intent.corporationID === corpID && whole(intent.characterID) && whole(intent.jobID) && key === `made:v2:${intent.jobID}` &&
      typeof intent.jobKey === "string" && Boolean(intent.jobKey) && typeof intent.goalID === "string" && Boolean(intent.goalID) &&
      intent.nodeKey === `${intent.goalID}/${intent.typeID}` && whole(intent.typeID) && whole(intent.units) &&
      native.jobID === intent.jobID && native.ownerID === corpID && native.installerID === intent.characterID &&
      native.productTypeID === intent.typeID && native.quantity === intent.units &&
      typeof native.deliveryReceiptID === "string" && Boolean(native.deliveryReceiptID) &&
      Number.isFinite(row.atMs) && typeof row.done === "boolean";
  }

  function sameRequest(intent, request) {
    return ["corporationID", "characterID", "jobID", "jobKey", "goalID", "nodeKey", "typeID"]
      .every(field => intent[field] === request[field]) &&
      (request.units == null || intent.units === request.units) &&
      (request.deliveryReceiptID == null || request.deliveryReceiptID === intent.native.deliveryReceiptID);
  }

  function intentOwned(corpID, key, intent) {
    if (!repo || typeof repo.getTableMutationRevision !== "function") return { errorMsg: "PROJECT_PLANNING_REVISION_UNSUPPORTED" };
    const revision = repo.getTableMutationRevision(table);
    const current = planningRead(corpID, key), saved = planningRead(corpID, key, true);
    if (current.errorMsg || saved.errorMsg) return { errorMsg: current.errorMsg || saved.errorMsg };
    if (!current.found || !validManufacturingRow(current.data, corpID, key) || !equal(current.data.intent, intent)) {
      return { errorMsg: "PROJECT_MANUFACTURING_INTENT_CHANGED" };
    }
    if (!saved.found) return { pending: true };
    if (!validManufacturingRow(saved.data, corpID, key) || !equal(saved.data.intent, intent)) {
      return { errorMsg: "PROJECT_MANUFACTURING_DURABLE_CONFLICT" };
    }
    // The selected read itself may reenter an owner. Re-read only this point.
    const final = planningRead(corpID, key);
    if (final.errorMsg || !final.found || !validManufacturingRow(final.data, corpID, key) || !equal(final.data.intent, intent) ||
        repo.getTableMutationRevision(table) !== revision) {
      return { errorMsg: "PROJECT_MANUFACTURING_INTENT_CHANGED" };
    }
    return { owned: true, row: final.data, saved: saved.data };
  }

  function finishManufactured(corpID, key, intent) {
    let owned = intentOwned(corpID, key, intent);
    if (!owned.owned) return manufacturingResult(owned.pending ? "pending" : "held", 0, false,
      owned.errorMsg || planningKick() || "PROJECT_MANUFACTURING_INTENT_PENDING");
    const options = { work: { key: `playerCorp:${key}`, kind: "manufacture", sourceID: intent.jobID,
      sourceKey: JSON.stringify(intent), corporationID: corpID, typeID: intent.typeID } };
    let result, goalError;
    try {
      const owner = goals(), goal = owner.getGoal(intent.goalID);
      if (!goal) goalError = "PROJECT_MANUFACTURING_GOAL_MISSING";
      else if (goal.corporationID !== corpID) goalError = "PROJECT_MANUFACTURING_GOAL_OWNER_CONFLICT";
      else result = owner.recordGoalContribution(intent.goalID, intent.characterID, intent.units, options);
    }
    catch (error) { goalError = error.code || error.message; }
    owned = intentOwned(corpID, key, intent);
    if (!owned.owned) return manufacturingResult("held", 0, false, owned.errorMsg || "PROJECT_MANUFACTURING_INTENT_CHANGED");
    if (goalError) return manufacturingResult("held", 0, true, goalError);
    if (!result || result.success !== true) {
      if (result && result.errorMsg === "GOAL_FUNDING_RESERVING" && !owned.row.held) {
        // Keep the existing cumulative first-hold statistic; repeated polls and
        // unrelated errors must not inflate it. The immutable intent is unchanged.
        const written = planningWrite(corpID, key, { ...owned.row, held: true });
        if (written) planningKick();
        owned = intentOwned(corpID, key, intent);
        if (!owned.owned) return manufacturingResult("held", 0, false, owned.errorMsg || "PROJECT_MANUFACTURING_INTENT_CHANGED");
        if (written) stats.held += 1;
      }
      return manufacturingResult("held", 0, true, result && result.errorMsg || "PROJECT_GOAL_WORK_REFUSED");
    }
    const data = result.data;
    if (!object(data) || !Number.isSafeInteger(data.credited) || data.credited < 0 || data.credited > intent.units ||
        !Number.isFinite(data.previousProgress) || data.currentProgress !== data.previousProgress + data.credited ||
        typeof data.completed !== "boolean") return manufacturingResult("held", 0, true, "PROJECT_GOAL_WORK_INVALID");
    if (data.durable !== true || data.pending === true) return manufacturingResult("pending", 0, true,
      data.durabilityError || "PROJECT_GOAL_WORK_PENDING");
    const outcome = { credited: data.credited, previousProgress: data.previousProgress,
      currentProgress: data.currentProgress, completed: data.completed };
    if (owned.row.done) {
      if (!equal(owned.row.outcome, outcome)) return manufacturingResult("held", 0, true, "PROJECT_MANUFACTURING_OUTCOME_CONFLICT");
      return manufacturingResult("complete", outcome.credited, true, null, { replayed: true });
    }
    if (!planningWrite(corpID, key, { ...owned.row, held: false, done: true, outcome })) {
      // A refused/throwing writer can have reentered another owner before its
      // ACK. Only the exact surviving intent may let industry release its claim.
      owned = intentOwned(corpID, key, intent);
      if (!owned.owned) return manufacturingResult("held", 0, false, owned.errorMsg || "PROJECT_MANUFACTURING_INTENT_CHANGED");
      return manufacturingResult("pending", 0, true, "PROJECT_MANUFACTURING_DONE_NOT_SAVED");
    }
    planningKick();
    owned = intentOwned(corpID, key, intent);
    if (!owned.owned) return manufacturingResult("held", 0, false, owned.errorMsg || "PROJECT_MANUFACTURING_INTENT_CHANGED");
    // Notices retain the author's best-effort contract. No exactly-once event
    // delivery is claimed across a death between publishing and the done ACK.
    if (outcome.credited > 0) {
      try { publish(result, intent.characterID); }
      catch (error) { warn(`goal ${intent.goalID} notices failed: ${error.message}`); }
    }
    stats.credited += outcome.credited;
    return manufacturingResult("complete", outcome.credited, true, null, { replayed: false });
  }

  function handoffManufactured(input) {
    const request = manufacturingRequest(input);
    if (!request) return manufacturingResult("refused", 0, false, "PROJECT_MANUFACTURING_REQUEST_INVALID");
    const key = `made:v2:${request.jobID}`, guard = `${request.corporationID}:${key}`;
    if (manufacturingCalls.has(guard)) return manufacturingResult("pending", 0, false, "PROJECT_MANUFACTURING_REENTRANT");
    manufacturingCalls.add(guard);
    try {
      // Capture the external clock before owner reads, not after their final
      // current-snapshot guard.
      const atMs = now();
      if (!Number.isFinite(atMs)) return manufacturingResult("refused", 0, false, "PROJECT_MANUFACTURING_TIME_INVALID");
      if (!repo || typeof repo.getTableMutationRevision !== "function") return manufacturingResult("held", 0, false, "PROJECT_PLANNING_REVISION_UNSUPPORTED");
      const admissionRevision = repo.getTableMutationRevision(table);
      const current = planningRead(request.corporationID, key), saved = planningRead(request.corporationID, key, true);
      const error = current.errorMsg || saved.errorMsg;
      if (error) return manufacturingResult("held", 0, false, error);
      if (repo.getTableMutationRevision(table) !== admissionRevision) return manufacturingResult("held", 0, false, "PROJECT_MANUFACTURING_INTENT_CHANGED");
      if (current.found || saved.found) {
        if (!current.found || !validManufacturingRow(current.data, request.corporationID, key) ||
            !sameRequest(current.data.intent, request)) return manufacturingResult("refused", 0, false, "PROJECT_MANUFACTURING_IDENTITY_CONFLICT");
        return finishManufactured(request.corporationID, key, detached(current.data.intent));
      }
      // Only first admission scans legacy history. Canonical replays already
      // have an immutable admission and must not enumerate it on every poll.
      // Selected SQL paths still deserialize the stored corporation row; this
      // avoids a second group selection, not all history-sized storage work.
      const currentRows = planningRead(request.corporationID, null), savedRows = planningRead(request.corporationID, null, true);
      if (currentRows.errorMsg || savedRows.errorMsg) return manufacturingResult("held", 0, false, currentRows.errorMsg || savedRows.errorMsg);
      // Callback-bearing reads can replace ownership even for work that does
      // not need manufacturing credit. Irrelevance releases an industry claim,
      // so it needs the same freshness check as admitting a new intent.
      const admissionGuard = () => {
        const final = planningRead(request.corporationID, key);
        return final.errorMsg || final.found || repo.getTableMutationRevision(table) !== admissionRevision
          ? manufacturingResult("pending", 0, false, final.errorMsg || "PROJECT_MANUFACTURING_INTENT_CHANGED") : null;
      };
      if (legacyMatches(currentRows.data, request) || legacyMatches(savedRows.data, request)) {
        // A v1 record (pre-v2 world) is left as it is and never credited
        // again, so no double credit; its delivered claim and wage are freed
        // instead of retried every pass.
        return admissionGuard() || manufacturingResult("irrelevant", 0, false, "PROJECT_MANUFACTURING_LEGACY_V1");
      }
      // Explicit planner namespaces are not missing active projects. Canonical
      // and ambiguous legacy identities were checked before this release gate.
      if (!request.goalID || request.nodeKey !== `${request.goalID}/${request.typeID}` ||
          /^(?:stock:|ship:)/.test(request.goalID) || request.goalID === "ammo" || request.goalID === "fuel") {
        return admissionGuard() || manufacturingResult("irrelevant");
      }
      const evidence = nativeDelivery(request);
      if (evidence.errorMsg) return manufacturingResult("held", 0, false, evidence.errorMsg);
      // Only the first admission consults the current project listing. An
      // omitted goal requires an owner lookup before a claim can be released.
      let targets;
      try { targets = listProjectGoals(request.corporationID); }
      catch (error) { return manufacturingResult("held", 0, false, error.message || "PROJECT_MANUFACTURING_GOAL_UNAVAILABLE"); }
      let target = Array.isArray(targets) && targets.find(goal => String(goal.goalID) === request.goalID);
      if (!target) {
        // Another job can complete the real target before this job first hands
        // off. Reuse the configuration interpreter without inventing remaining
        // quantity. Only a positively completed, same-corp target is eligible.
        // A deleted, closed or expired project of this corp can take no credit:
        // its delivered claim is freed, as before v2. Unreadable or foreign
        // records keep industry's claim.
        try {
          const owner = goals(), lookup = owner.readGoalStatus?.(request.goalID);
          if (lookup?.success !== true || (lookup.found !== true && lookup.found !== false)) {
            return manufacturingResult("held", 0, false, lookup?.errorMsg || "PROJECT_MANUFACTURING_GOAL_UNAVAILABLE");
          }
          if (!lookup.found) {
            return admissionGuard() || manufacturingResult("irrelevant", 0, false, "PROJECT_MANUFACTURING_GOAL_GONE");
          }
          const goal = lookup.data, states = owner.GOAL_STATE;
          if (!goal || goal.corporationID !== request.corporationID || !states || !whole(states.COMPLETED)) {
            return manufacturingResult("held", 0, false, "PROJECT_MANUFACTURING_GOAL_NOT_LISTED");
          }
          if (goal.state === states.CLOSED || goal.state === states.EXPIRED ||
              (goal.state === states.ACTIVE && goal.dueAtMs && goal.dueAtMs < atMs)) {
            return admissionGuard() || manufacturingResult("irrelevant", 0, false, "PROJECT_MANUFACTURING_GOAL_GONE");
          }
          if (goal.state !== states.COMPLETED) {
            return manufacturingResult("held", 0, false, "PROJECT_MANUFACTURING_GOAL_NOT_LISTED");
          }
          const decoded = decodeContributionConfig(goal.contributionConfig);
          if (!decoded.ok) return manufacturingResult("held", 0, false, "PROJECT_MANUFACTURING_GOAL_TARGET_UNREADABLE");
          target = interpretConfiguration(decoded.config);
        } catch (error) {
          return manufacturingResult("held", 0, false, error.message || "PROJECT_MANUFACTURING_GOAL_UNAVAILABLE");
        }
        // A completed manufacturing target follows the normal keyed owner
        // protocol: it durably accepts zero, then closes this immutable intent.
        // A Deliver Item target still needs no automatic manufacturing credit.
      }
      if (target.kind === "deliver" && target.typeID === request.typeID) return admissionGuard() || manufacturingResult("irrelevant");
      if (target.kind !== "manufacture" || target.typeID !== request.typeID) {
        return manufacturingResult("refused", 0, false, "PROJECT_MANUFACTURING_GOAL_TARGET_CONFLICT");
      }
      const changed = admissionGuard();
      if (changed) return changed;
      const intent = { corporationID: request.corporationID, characterID: request.characterID, jobID: request.jobID,
        jobKey: request.jobKey, goalID: request.goalID, nodeKey: request.nodeKey, typeID: request.typeID,
        units: evidence.data.quantity, native: evidence.data };
      if (!planningWrite(request.corporationID, key, { protocol: 2, key, intent, done: false, atMs })) {
        return manufacturingResult("pending", 0, false, "PROJECT_MANUFACTURING_INTENT_NOT_SAVED");
      }
      return finishManufactured(request.corporationID, key, intent);
    } finally { manufacturingCalls.delete(guard); }
  }

  function creditManufactured(request) {
    const result = handoffManufactured(request);
    return result.status === "complete" && result.replayed !== true ? result.credited : 0;
  }

  function resumeManufacturedRecord(corpID, record) {
    if (!validManufacturingRow(record, corpID, record.key)) return manufacturingResult("held", 0, false, "PROJECT_MANUFACTURING_INTENT_INVALID");
    const intent = record.intent;
    return handoffManufactured({ corporationID: corpID, characterID: intent.characterID, job: {
      jobID: intent.jobID, key: intent.jobKey, goalID: intent.goalID, nodeKey: intent.nodeKey,
      typeID: intent.typeID, units: intent.units, deliveryReceiptID: intent.native.deliveryReceiptID,
    } });
  }

  // The industry worker can pump these durable intents without running item
  // delivery or requiring an available courier/office.
  function resumeManufactured(corporationID) {
    const corpID = toPositiveInt(corporationID, 0), selected = planningRead(corpID, null);
    if (!corpID || selected.errorMsg || !selected.found) return 0;
    let finished = 0;
    for (const record of Object.values(selected.data)) {
      if (!object(record) || record.done || typeof record.key !== "string" || !record.key.startsWith("made:v2:")) continue;
      const result = resumeManufacturedRecord(corpID, record);
      if (result.status === "complete" && result.replayed !== true) finished += 1;
    }
    return finished;
  }


  // The keyed move into the Projects hangar (a replay after a restart is a
  // no-op in raw), then the credit. Returns units credited, or null when the
  // move failed (the record is dropped).
  function finishDelivery(corpID, office, record) {
    const moved = itemStore().moveItemToLocationIdempotent(record.itemID, record.locationID, FLAG_PROJECTS, record.units, {
      receiptKey: `playerCorp:project:${record.key}`,
      fingerprint: { itemID: record.itemID, flagID: FLAG_PROJECTS, quantity: record.units, goalID: String(record.goalID), characterID: record.characterID },
    });
    if (!moved || moved.success !== true) {
      warn(`corp=${corpID} goal ${record.goalID} move of item ${record.itemID} failed: ${(moved && moved.errorMsg) || "no answer"}`);
      writeRecord(corpID, record.key, null);
      return null;
    }
    const credited = deliveries().creditGoalDelivery({
      corporationID: corpID, characterID: record.characterID, office, typeID: record.typeID, quantity: record.units,
    });
    writeRecord(corpID, record.key, { ...record, done: true });
    stats.delivered += credited;
    return credited;
  }

  // Moves what the corp has of each open Deliver item project's type into
  // the Projects hangar, credited to the member. Returns units delivered.
  function deliverForProjects({ corporationID, characterID }) {
    const corpID = toPositiveInt(corporationID, 0);
    const member = toPositiveInt(characterID, 0);
    const office = getOffice(corpID);
    if (!office || !member) return 0;
    let delivered = 0;
    for (const goal of listProjectGoals(corpID) || []) {
      if (goal.kind !== "deliver" || !goal.typeID) continue;
      let acceptable = deliveries().getAcceptableQuantity(corpID, member, office, goal.typeID);
      if (!(acceptable > 0)) continue;
      const stacks = [];
      const flags = divisionFlags(corpID);
      for (const locationID of [office.officeID, office.officeFolderID, office.itemID].map((id) => toPositiveInt(id, 0)).filter(Boolean)) {
        for (const item of itemStore().listContainerItems(corpID, locationID, null) || []) {
          if (toPositiveInt(item.typeID, 0) !== goal.typeID || !flags.includes(toPositiveInt(item.flagID, 0))) continue;
          // Packaged or stackable only: raw refuses assembled hulls and anything holding items.
          if (Number(item.singleton) === 1 && toPositiveInt(item.categoryID, 0) === SHIP_CATEGORY_ID) continue;
          if (!stacks.some((entry) => entry.itemID === item.itemID)) stacks.push(item);
        }
      }
      for (const item of stacks.sort((a, b) => toPositiveInt(a.itemID, 0) - toPositiveInt(b.itemID, 0))) {
        if (!(acceptable > 0)) break;
        const have = Number(item.singleton) ? 1 : toPositiveInt(item.quantity || item.stacksize, 0);
        const quantity = Math.min(have, acceptable);
        if (!quantity) continue;
        // Unique per delivery: raw replays a receipt key it has seen.
        const key = `deliver:${String(goal.goalID).replace(/\//g, "_")}:${item.itemID}:${quantity}:${member}:${now()}`;
        try {
          deliveries().assertGoalDelivery({ corporationID: corpID, characterID: member, office, item, quantity });
        } catch (error) {
          warn(`corp=${corpID} goal ${goal.goalID} refused ${quantity} of item ${item.itemID}: ${error.message}`);
          continue;
        }
        const record = {
          key, goalID: goal.goalID, typeID: goal.typeID, characterID: member, units: quantity,
          itemID: item.itemID, locationID: toPositiveInt(item.locationID, 0), before: memberProgress(goal.goalID, member), atMs: now(),
        };
        if (!writeRecord(corpID, key, record)) continue;
        const credited = finishDelivery(corpID, office, record);
        if (credited === null) continue;
        acceptable -= quantity;
        delivered += credited;
      }
    }
    return delivered;
  }

  // Delivery recovery keeps its existing protocol. Manufacturing has its own
  // pump so a courier's availability never owns a delivered job's credit retry.
  function resumeDeliveries(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!repo) return 0;
    let rows = {};
    try {
      const result = repo.read(table, `/progress/${corpID}`);
      rows = result && result.success && result.data && typeof result.data === "object" ? result.data : {};
    } catch (_) {
      return 0;
    }
    let finished = 0;
    for (const record of Object.values(rows)) {
      if (!record || record.done) continue;
      if (!String(record.key).startsWith("deliver:")) continue;
      if (memberProgress(record.goalID, record.characterID) > record.before) {
        writeRecord(corpID, record.key, { ...record, done: true });
        continue;
      }
      const office = getOffice(corpID);
      if (!office) continue;
      if (finishDelivery(corpID, office, record) !== null) finished += 1;
    }
    return finished;
  }

  // The stacks of deliveries a restart cut off (resume moves them): a drop's
  // Stack All leaves them be.
  function claimedItemIDs(corporationID) {
    const ids = new Set();
    if (!repo) return ids;
    const result = repo.read(table, `/progress/${toPositiveInt(corporationID, 0)}`);
    const rows = result && result.success && result.data && typeof result.data === "object" ? result.data : {};
    for (const record of Object.values(rows)) {
      if (!record || record.done || !String(record.key).startsWith("deliver:")) continue;
      if (toPositiveInt(record.itemID, 0)) ids.add(toPositiveInt(record.itemID, 0));
    }
    return ids;
  }

  function resume(corporationID) {
    return resumeManufactured(corporationID) + resumeDeliveries(corporationID);
  }

  return Object.freeze({ claimedItemIDs, handoffManufactured, creditManufactured, resumeManufactured, resumeDeliveries, deliverForProjects, resume, stats: () => ({ ...stats }) });
}

module.exports = { FLAG_PROJECTS, createProjectProgress };
