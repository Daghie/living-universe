"use strict";
const policy = require("./moonBeltPolicy");

// The mining owner supplies targeted reads/writes and a durable journal fence.
// Only visited occupied belts acquire rows. Reconcile touches one slot and two
// rocks; old generations are removed only after their replacement is durable.
function createDeposits(d) {
  let lastClockSave = -Infinity;
  const pending = new Set();
  const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
  const slotPath = (systemID, beltID) => `/systems/${systemID}/moonBelts/${beltID}`;
  const rockPath = (systemID, id) => `/systems/${systemID}/entities/${id}`;
  function write(path, value) {
    if (d.write(path, value)?.success !== true) throw Error("MOON_BELT_WRITE_FAILED");
  }
  // The store said "a batch is still in flight" and nothing has changed since: a second look
  // can only say the same, so callers skip the work (and the row writes) until it clears.
  let fenceWaiting = false, fenceWaitingEpoch = null;
  function fencePending() {
    return fenceWaiting && d.busy?.() === true &&
      !(fenceWaitingEpoch !== null && (d.journalEpoch?.() ?? null) > fenceWaitingEpoch);
  }
  function pendingError() { return Object.assign(Error("MOON_BELT_FENCE_PENDING"), { pending: true }); }
  // #272: the table's journal epoch at a slot's first pending fence. A diff completed after it
  // holds the slot's rows however dirty the table is again; a busy world rarely grants a handoff.
  const pendingEpochs = new Map();
  function stage(path) {
    pending.add(path);
    pendingEpochs.delete(path);
  }
  function fence(path) {
    const epoch = d.journalEpoch?.() ?? null;
    // b24 epoch-ack window: stored values are the mark (batches taken, in flight included).
    const mark = epoch === null ? null : (d.journalMark?.() ?? epoch);
    if (epoch !== null && pendingEpochs.has(path) && epoch > pendingEpochs.get(path)) {
      pendingEpochs.delete(path);
      fenceWaiting = false; fenceWaitingEpoch = null;
      return;
    }
    const result = d.fence();
    fenceWaiting = result?.success !== true && result?.pending === true;
    fenceWaitingEpoch = fenceWaiting ? mark : null;
    if (result?.success === true) {
      pendingEpochs.delete(path);
      return;
    }
    if (result?.pending === true && mark !== null && !pendingEpochs.has(path)) pendingEpochs.set(path, mark);
    throw Object.assign(
      Error(result?.pending === true ? "MOON_BELT_FENCE_PENDING" : "MOON_BELT_FENCE_FAILED"),
      { pending: result?.pending === true });
  }
  function handoff(errorMessage) {
    const result = d.handoff?.();
    if (result && result.success !== true) throw Error(errorMessage);
  }
  // THE CLOCK. Renewal counts real (wall-clock) time since 13 Oct 2026, so time the server was off counts.
  // Only this function decides. To use server online time again, return the saved base plus d.elapsedMs().
  // (The name onlineMs is kept for callers; the value is real time. Old rows hold online-time stamps, which are
  // far in the past on this clock, so a deposit that was waiting is due at once.)
  function onlineMs() {
    const now = Number(d.nowMs());
    if (!Number.isFinite(now) || now < 0) throw Error("MOON_BELT_CLOCK_INVALID");
    return Math.trunc(now);
  }
  function checkpointClock(force = false) {
    const online = onlineMs();
    if (!force && online - lastClockSave < 60_000) return;
    write("/moonBeltClock", { revision: policy.REVISION, onlineMs: online });
    // Staged rows behind an in-flight batch join the next normal flush. This
    // accepts pending dirty rows without claiming durability; depletion and
    // generation changes still require their explicit clock/resource fence.
    handoff("MOON_BELT_CLOCK_HANDOFF_FAILED");
    lastClockSave = online;
  }
  function readSlot(systemID, beltID) { return clone(d.read(slotPath(systemID, beltID))); }
  function renewalDue(systemID, beltID) {
    const row = readSlot(systemID, beltID);
    return !pending.has(slotPath(systemID, beltID)) && row?.phase === "ready" &&
      row.depletedAtOnlineMs !== null && onlineMs() - row.depletedAtOnlineMs >= policy.RENEWAL_MS;
  }
  function noteDepletion(systemID, beltID) {
    const path = slotPath(systemID, beltID), row = readSlot(systemID, beltID);
    if (!row || row.phase !== "ready" || row.depletedAtOnlineMs !== null) return false;
    const rocks = row.entityIDs.map(id => d.read(rockPath(systemID, id)));
    if (!rocks.every(rock => rock?.resourceSource === policy.SOURCE && rock.resourceGeneration === row.generation && rock.remainingQuantity === 0)) return false;
    stage(path);
    write(path, { ...row, depletedAtOnlineMs: onlineMs() });
    write("/moonBeltClock", { revision: policy.REVISION, onlineMs: onlineMs() });
    fence(path); pending.delete(path);
    return true;
  }
  function reconcile(systemID, belt, band) {
    const beltID = Number(belt.itemID), path = slotPath(systemID, beltID);
    if (!policy.occupied(beltID, band)) return { rocks: [], changed: false };
    checkpointClock();
    let row = readSlot(systemID, beltID), changed = false;
    if (pending.has(path)) { if (fencePending()) throw pendingError(); fence(path); pending.delete(path); changed = true; }
    if (row && (row.policyRevision !== policy.REVISION || row.source !== policy.SOURCE || row.beltID !== beltID ||
      row.systemID !== systemID || row.band !== band || !Number.isSafeInteger(row.generation) || row.generation < 1 ||
      !["preparing", "ready"].includes(row.phase) || !Array.isArray(row.entityIDs) ||
      !(row.depletedAtOnlineMs === null || Number.isFinite(row.depletedAtOnlineMs) && row.depletedAtOnlineMs >= 0)))
      throw Error("MOON_BELT_POLICY_OR_STATE_INVALID");
    if (row?.phase === "ready") {
      const expectedIDs = policy.definitions(belt, band, row.generation).map(rock => rock.itemID);
      if (row.entityIDs.length !== 2 || row.entityIDs.some((id, i) => id !== expectedIDs[i]))
        throw Error("MOON_BELT_IDENTITY_INVALID");
      const states = row.entityIDs.map(id => d.read(rockPath(systemID, id)));
      if (states.some(state => !state || state.resourceSource !== policy.SOURCE || state.resourceGeneration !== row.generation))
        throw Error("MOON_BELT_RESOURCE_STATE_MISSING");
      if (row.depletedAtOnlineMs === null && states.every(state => state.remainingQuantity === 0)) {
        noteDepletion(systemID, beltID); row = readSlot(systemID, beltID);
      }
      if (row.depletedAtOnlineMs === null || onlineMs() - row.depletedAtOnlineMs < policy.RENEWAL_MS)
        return { rocks: policy.definitions(belt, row.band, row.generation), changed };
      // A completely depleted generation has no live mining targets. New IDs
      // make any saved old allocations harmless, including after receipt prune.
      row = { ...row, generation: row.generation + 1, phase: "preparing", previousEntityIDs: row.entityIDs,
        entityIDs: [], depletedAtOnlineMs: null };
    }
    if (!row) row = { policyRevision: policy.REVISION, source: policy.SOURCE, systemID, beltID, band,
      generation: 1, phase: "preparing", entityIDs: [], depletedAtOnlineMs: null };
    const rocks = policy.definitions(belt, row.band, row.generation);
    if (row.phase === "preparing") {
      stage(path);
      row.entityIDs = rocks.map(rock => rock.itemID);
      write(path, row); // Frozen intent precedes the finite resource baselines.
      for (const rock of rocks) {
        const target = rockPath(systemID, rock.itemID);
        const saved = d.read(target);
        if (!saved) write(target, d.baseline(rock));
        else if (saved.resourceSource !== policy.SOURCE || saved.resourceGeneration !== row.generation ||
          saved.yieldTypeID !== rock.typeID || saved.originalQuantity !== rock.quantity ||
          saved.remainingQuantity < 0 || saved.remainingQuantity > rock.quantity)
          throw Error("MOON_BELT_BASELINE_CONFLICT");
      }
      row.phase = "ready"; write(path, row);
      write("/moonBeltClock", { revision: policy.REVISION, onlineMs: onlineMs() });
      fence(path); pending.delete(path); changed = true;
    }
    // A failed cleanup cannot issue a second generation. Old rocks are zero;
    // the existing finite transaction receipts keep their original identities.
    for (const id of row.previousEntityIDs || []) d.remove(rockPath(systemID, id));
    if (row.previousEntityIDs) {
      delete row.previousEntityIDs; write(path, row);
      handoff("MOON_BELT_CLEANUP_HANDOFF_FAILED");
    }
    return { rocks, changed };
  }
  function available(systemID, state) {
    const path = slotPath(systemID, state.beltID);
    const row = d.read(path);
    return !pending.has(path) && row?.phase === "ready" && row.policyRevision === policy.REVISION &&
      row.generation === state.resourceGeneration && row.entityIDs?.includes(state.entityID);
  }
  function commitRemainder(systemID, state) {
    // Owner decision C2 (29 Oct 2026): a moon rock persists like an ordinary belt
    // rock. The debit is written and saved by the ordinary flush; no per-cycle
    // fence, no wait for an idle store. After a crash the last unsaved cycle of
    // moon ore may be mined again, exactly as on ordinary belts. The slot itself
    // (generation, depletion) keeps its fence.
    if (!available(systemID, state)) throw Error("MOON_BELT_NOT_READY");
    const prior = d.read(rockPath(systemID, state.entityID));
    if (!prior || state.remainingQuantity < 0 || state.remainingQuantity > prior.remainingQuantity ||
      state.yieldTypeID !== prior.yieldTypeID) throw Error("MOON_BELT_DELTA_INVALID");
    write(rockPath(systemID, state.entityID), state);
  }
  return { reconcile, fencePending, noteDepletion, onlineMs, checkpointClock, readSlot, renewalDue, available, commitRemainder };
}

module.exports = { createDeposits };
