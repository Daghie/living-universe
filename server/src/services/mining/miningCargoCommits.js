"use strict";

// A synchronous domain journal bridges rock state and cargo receipts.
// Persist intent, deplete once, grant once, then acknowledge. Unknown outcomes
// retain the intent; no later resource user may pass a pending settlement.
const { createTableRepository } = require("../../gameStore/tableRepository");
const repo = createTableRepository("service:mining");
const log = require("../../utils/logger");
const cargo = require("./npcMiningCargo");
const native = require("../../space/npc/nativeNpcStore");
const TABLE = "miningCargoCommits";
const clone = value => JSON.parse(JSON.stringify(value));
const fail = errorMsg => ({ success: false, errorMsg });
function records() { const result = repo.read(TABLE, "/"); return result.success ? result.data || {} : {}; }
let indexedRoot;
let restoredCorpCargo;
let retainedPaidHolds;
let bootCargoReconciled = false;
const rearmRollbacks = new Map();

function readRetainedPaidMiningHolds() {
  const result = repo.read(TABLE, "/");
  if (!result?.success && !["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"].includes(result?.errorMsg)) return result || fail("PAID_MINING_READ_FAILED");
  const holds = new Map();
  const activeOps = new Map();
  for (const [key, scope] of Object.entries(result.data || {})) {
    if (!key.startsWith("paid-corp:")) continue;
    if (!scope || typeof scope !== "object" || Array.isArray(scope)) return fail("PAID_MINING_INVALID_SCOPE");
    for (const paid of Object.values(scope)) {
      if (paid?.phase !== "paid" && paid?.phase !== "extracted") continue;
      const corporationID = Number(String(paid.opID).split("-")[0]);
      const entry = activeOps.get(paid.opID) || repo.read("playerCorpMembers", "/ops/" + corporationID);
      activeOps.set(paid.opID, entry);
      if (!entry.success && !["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"].includes(entry.errorMsg)) return entry;
      const op = entry.data?.ops?.[paid.opID];
      const attendee = op?.attendees?.[paid.characterID];
      if (op?.type !== "mining" || op.corporationID !== corporationID || !["rallying", "running", "returning"].includes(op.status) ||
          attendee?.issuedHullItemID !== paid.issuedHullID || !["staged", "returning"].includes(attendee.state)) continue;
      const hold = cargo.corpMiningHoldKey(paid.opID, paid.characterID, paid.issuedHullID);
      if (!hold || key !== "paid-corp:" + paid.opID) return fail("PAID_MINING_INVALID_HOLD");
      if (!holds.has(hold)) holds.set(hold, { itemID: paid.issuedHullID, cargoIDs: new Set() });
    }
  }
  return { success: true, data: holds };
}

function priorCorpExtractionQuantity(row, { slot, proof }) {
  const grant = proof.cargo;
  if (!grant?.next || grant.commandID !== proof.commandID || grant.cargoID !== row.cargoID ||
      !Number.isSafeInteger(grant.expectedRevision) || grant.expectedRevision < 0 ||
      row.miningRevision !== grant.expectedRevision + 1 || proof.actorID !== slot.entityID ||
      proof.resourceID !== slot.targetID || proof.systemID !== slot.systemID ||
      proof.state?.lastCargoCommit !== proof.commandID) return null;
  const { next, previous } = grant;
  const matchesCustody = other => other.cargoID === row.cargoID && other.corpMiningHold === row.corpMiningHold &&
    other.entityID === row.entityID && other.ownerID === row.ownerID && other.typeID === row.typeID &&
    other.miningOwnerInstanceID === row.miningOwnerInstanceID && other.moduleID === row.moduleID;
  if (slot.entityID !== row.entityID || slot.ownerInstanceID !== row.miningOwnerInstanceID || !matchesCustody(next) ||
      next.quantity !== row.quantity || (previous && (!matchesCustody(previous) ||
        previous.miningRevision !== grant.expectedRevision)) || (!previous && grant.expectedRevision !== 0)) return null;
  const before = previous?.quantity ?? 0;
  return Number.isSafeInteger(before) && before >= 0 && Number.isSafeInteger(row.quantity) &&
    Number.isSafeInteger(proof.transferred) && proof.transferred > 0 && row.quantity - before === proof.transferred
    ? before : null;
}

function provenPriorCargoQuantities(rows, extracts) {
  const provenByCargoID = new Map();
  for (const row of rows) {
    const extraction = extracts.get(row.miningMutation?.commandID);
    const before = extraction && priorCorpExtractionQuantity(row, extraction);
    if (before != null) provenByCargoID.set(row.cargoID, before);
  }
  return provenByCargoID;
}

function readLiveCorpExtractionHold(entity, { slot, proof }) {
  const issued = entity.corpIssuedMiningHull;
  const key = issued && cargo.corpMiningHoldKey(issued.opID, issued.characterID, issued.itemID);
  if (!key || proof.status !== "completed" || proof.commandID !== slot.extractionKey ||
      slot.opID !== issued.opID || slot.characterID !== issued.characterID || slot.issuedHullID !== issued.itemID) {
    return fail("CORP_MINING_MIRROR_OWNER_UNCONFIRMED");
  }
  const rows = native.listNativeCargoForEntity(entity.itemID).filter(row => row.corpMiningHold === key && !row.moduleID);
  const result = rows.find(row => row.cargoID === proof.cargo?.cargoID);
  const before = result?.miningMutation?.commandID === proof.commandID ? priorCorpExtractionQuantity(result, { slot, proof }) : null;
  if (before == null) return fail("CORP_MINING_MIRROR_PROOF_CHANGED");
  return { success: true, rows, provenByCargoID: new Map([[result.cargoID, before]]) };
}

// includeDropped (the ops15-16 release and its general form): a hold whose every slot closed as a dropped
// (cancelled) extraction is also returned, so ore of its EARLIER completed cycles that still sits in the
// retained hull cargo rows is credited instead of stranded. Without it a dropped slot is simply skipped.
function completedMiningHolds(corporationID, opID, { includeDropped = false } = {}) {
  const scope = readPaidScope(opID);
  if (!scope.success) return scope;
  const finished = new Map();
  const blocked = new Set();
  for (const record of Object.values(scope.data)) {
    const key = cargo.corpMiningHoldKey(record?.opID, record?.characterID, record?.issuedHullID);
    if (!key || record.opID !== opID || !opID.startsWith(corporationID + "-")) return fail("PAID_MINING_INVALID_HOLD");
    if (record.ownerInstanceID === native.miningCargoOwnerInstanceID) {
      blocked.add(key);
      continue;
    }
    if (record.phase === "paid" || record.phase === "extracted") {
      const proof = readCompletedCorpExtraction(record);
      if (!proof) {
        // A stale-dropped extraction closed as extracted has no ore to deliver.
        if (readDroppedCorpExtraction(record)) {
          if (includeDropped && !finished.has(key)) finished.set(key, { slot: record, extracts: new Map() });
          continue;
        }
        if (record.phase === "extracted") return fail("PAID_MINING_COMPLETION_UNCONFIRMED");
        blocked.add(key);
        continue;
      }
      const hold = finished.get(key) || { slot: record, extracts: new Map() };
      hold.extracts.set(record.extractionKey, { slot: record, proof });
      finished.set(key, hold);
    }
  }
  for (const key of blocked) finished.delete(key);
  if (!finished.size) return { success: true, data: [] };
  if (!bootCargoReconciled) {
    const recovered = reconcile();
    if (!recovered.success) return recovered;
  }
  const holds = [];
  for (const [key, { slot, extracts }] of finished) {
    const indexed = retainedPaidHolds.get(key);
    if (!indexed) continue;
    const rows = [...indexed.cargoIDs].sort((a, b) => a - b).map(id => native.getNativeCargo(id)).filter(Boolean);
    if (rows.length && rows.some(row => row.corpMiningHold !== key || row.moduleID ||
        row.entityID !== rows[0].entityID || row.miningOwnerInstanceID !== rows[0].miningOwnerInstanceID ||
        row.miningOwnerInstanceID === native.miningCargoOwnerInstanceID)) {
      return fail("PAID_MINING_CARGO_CHANGED");
    }
    const provenByCargoID = provenPriorCargoQuantities(rows, extracts);
    holds.push({ corpOp: { corporationID, opID, characterID: slot.characterID, issuedHullItemID: slot.issuedHullID },
      holdingID: slot.issuedHullID, rows, provenByCargoID, allDropped: extracts.size === 0 });
  }
  return { success: true, data: holds };
}

function restoreRearmScope(opID) {
  const restored = repo.write(TABLE, paidScopePath(opID), rearmRollbacks.get(opID));
  if (!restored.success) return restored;
  const fence = repo.flushTableSync(TABLE, { caller: "mining.paidRearmRollback" });
  if (!fence?.success) return fence || fail("PAID_MINING_RESUME_ROLLBACK_PENDING");
  rearmRollbacks.delete(opID);
  return { success: true };
}

function commitPaidCorpRearm(opID, activations) {
  const read = readPaidScope(opID);
  if (!read.success) return read;
  const original = clone(read.data);
  const expected = Object.values(original).filter(slot => slot?.phase === "paid" &&
    slot.ownerInstanceID !== native.miningCargoOwnerInstanceID && !readCompletedCorpExtraction(slot));
  const next = { ...original };
  const selected = new Set();
  for (const activation of activations) {
    const { saved, prior, pth, replay } = activation;
    if (!replay || !prior || saved.opID !== opID || saved.ownerInstanceID !== native.miningCargoOwnerInstanceID ||
        pth !== paidScopePath(opID) + "/" + saved.issuedModuleID || selected.has(saved.issuedModuleID) ||
        prior.ownerInstanceID === native.miningCargoOwnerInstanceID ||
        JSON.stringify(prior) !== JSON.stringify(original[saved.issuedModuleID])) {
      return fail("PAID_MINING_RESUME_SCOPE_CHANGED");
    }
    selected.add(saved.issuedModuleID);
    next[saved.issuedModuleID] = saved;
  }
  if (!expected.length || expected.length !== selected.size) return fail("PAID_MINING_RESUME_INCOMPLETE");
  const staged = repo.write(TABLE, paidScopePath(opID), next);
  if (!staged.success) return staged;
  let fence;
  try {
    fence = repo.flushTableSync(TABLE, { caller: "mining.paidRearm" });
  } finally {
    if (!fence?.success) {
      rearmRollbacks.set(opID, original);
      restoreRearmScope(opID);
    }
  }
  if (!fence?.success) return fence || fail("PAID_MINING_RESUME_PENDING");
  for (const activation of activations) delete activation.prior;
  return { success: true };
}

function rebindPaidMiningHold(entity, acknowledgeCustody) {
  const issued = entity.corpIssuedMiningHull;
  const key = issued && cargo.corpMiningHoldKey(issued.opID, issued.characterID, issued.itemID);
  const move = key && retainedPaidHolds?.get(key);
  if (!move) return fail("PAID_MINING_HOLD_INDEX_UNAVAILABLE");
  const rows = [...move.cargoIDs].map(id => native.getNativeCargo(id));
  if (rows.some(row => !row || row.corpMiningHold !== key || row.moduleID)) return fail("PAID_MINING_CARGO_CHANGED");
  const scope = readPaidScope(issued.opID);
  if (!scope.success) return scope;
  const extracts = new Map();
  for (const slot of Object.values(scope.data)) {
    if (slot.opID !== issued.opID || slot.characterID !== issued.characterID || slot.issuedHullID !== issued.itemID) continue;
    const proof = readCompletedCorpExtraction(slot);
    if (proof) extracts.set(slot.extractionKey, { slot, proof });
  }
  // The transfer below replaces the last Native cargo mutation. Do not hide
  // the extraction proof before its existing custody batch is durable.
  const accepted = acknowledgeCustody(issued.itemID, rows, provenPriorCargoQuantities(rows, extracts));
  if (!accepted.success) return accepted;
  for (const previous of rows) {
    const id = previous.cargoID;
    if (previous.entityID === entity.itemID && previous.miningOwnerInstanceID === native.miningCargoOwnerInstanceID) continue;
    const result = native.applyMiningCargoMutation({ cargoID: id, previous, expectedRevision: previous.miningRevision,
      next: { ...previous, entityID: entity.itemID, miningOwnerInstanceID: native.miningCargoOwnerInstanceID },
      commandID: "corp-mining-resume:" + native.miningCargoOwnerInstanceID + ":" + entity.itemID + ":" + id });
    if (!result.success) return result;
  }
  cargo.refresh(entity);
  return { success: true };
}
function readPreviousCorpCustody() {
  if (restoredCorpCargo) return true;
  const result = repo.read("miningCustodyState", "/deliveriesByManifestID");
  if (!result.success && !["TABLE_NOT_FOUND", "ENTRY_NOT_FOUND"].includes(result.errorMsg)) return false;
  const owned = new Map();
  for (const delivery of Object.values(result.data || {})) {
    if (!delivery?.corpOp || delivery.status !== "sealed") continue;
    if (!Array.isArray(delivery.cargoPlan) || !delivery.cargoPlan.length) return false;
    for (const row of delivery.cargoPlan) {
      if (!Number.isSafeInteger(row?.cargoID) || typeof row.miningOwnerInstanceID !== "string") return false;
      const prior = owned.get(row.cargoID);
      if (prior && prior !== row.miningOwnerInstanceID) return false;
      owned.set(row.cargoID, row.miningOwnerInstanceID);
    }
  }
  restoredCorpCargo = owned;
  return true;
}
let pendingByResource = new Map();
let pendingByActor = new Map();
function pendingIndex() {
  const root = records();
  if (root === indexedRoot) return;
  indexedRoot = root;
  pendingByResource = new Map(); pendingByActor = new Map();
  for (const entry of Object.entries(root)) {
    const record = entry[1];
    if (record.status !== "pending") continue;
    const resource = `${record.systemID}:${record.resourceID}`;
    if (!pendingByResource.has(resource)) pendingByResource.set(resource, []);
    if (!pendingByActor.has(record.actorID)) pendingByActor.set(record.actorID, []);
    pendingByResource.get(resource).push(entry); pendingByActor.get(record.actorID).push(entry);
  }
}
// Intents whose fence timed out: the row is still queued in the store and may commit later, so
// it is NOT a known failure and must not be reverted. The next commit's reconcileActor settles
// it, but the intent's durability is unknown until it is re-fenced: settle writes it again
// before anything may be depleted or granted, so a crash in between can always recover it.
const uncertainIntents = new Set();
// A failed write puts the previous record back. If that record is still a PENDING intent its fence
// never succeeded, so the uncertain marker must survive: a later settle re-fences it before it may
// grant. Only a revert that leaves no pending record clears the marker.
function revertUncertainWrite(key, before) {
  if (before) repo.write(TABLE, `/${key}`, before); else repo.remove(TABLE, `/${key}`);
  if (!before || before.status !== "pending") uncertainIntents.delete(key);
}
function write(key, record) {
  indexedRoot = undefined;
  repo.ensureTable(TABLE);
  const before = records()[key];
  const result = repo.write(TABLE, `/${key}`, record);
  if (!result.success) return result;
  try {
    // F3 W2 (go1q 77b): only the PLAYER commit carries the jumpable caller ("mining.cargoCommit"); an NPC/corp/paid intent or
    // completion keeps waiting behind a chunk train like today ("mining.cargoCommitNpc" is not in the gameStore allowlist).
    // Two literal calls on purpose: every sync flush site stays statically tagged (miningFlushCallerTags pins the count).
    const flushed = record && record.player
      ? repo.flushTableSync(TABLE, { caller: "mining.cargoCommit" })
      : repo.flushTableSync(TABLE, { caller: "mining.cargoCommitNpc" });
    if (flushed?.success) { uncertainIntents.delete(key); return { success: true }; }
    if (flushed?.timedOut === true) {
      // The batch stays queued and commits later; the unknown outcome retains the intent.
      uncertainIntents.add(key);
      return { success: false, pending: true, errorMsg: flushed.errorMsg || "MINING_INTENT_FLUSH_FAILED" };
    }
    revertUncertainWrite(key, before);
    return flushed || fail("MINING_INTENT_FLUSH_FAILED");
  } catch (error) {
    revertUncertainWrite(key, before);
    throw error;
  }
}
function settle(key, record) {
  if (record.status === "completed") return { success: true, duplicate: true, data: clone(record) };
  if (record.status === "cancelled") return { success: true, duplicate: true, cancelled: true, data: clone(record) };
  // A timed-out fence left this intent's durability unknown. Re-fence it before the depletion
  // and the grant below: if the batch really failed, nothing durable may depend on it.
  if (uncertainIntents.has(key)) {
    const reflushed = write(key, clone(record));
    if (!reflushed.success) return reflushed;
  }
  // The rock row may have moved while this intent waited for its fence (a reset, a rebase or a
  // batch writer). Its previousState then no longer matches the row, so granting it would mint
  // ore and only afterwards fail the debit stale. Re-validate against the row first: a stale
  // intent is dropped with no grant and no debit, and it no longer refuses the ship's commits.
  const fresh = require("./miningRuntimeState").commitCargoDepletion(record, { validateOnly: true });
  if (!fresh.success) {
    if (fresh.errorMsg === "MINING_RESOURCE_COMMIT_STALE") return dropStaleIntent(key, record);
    return fresh;
  }
  // Player custody may cancel an ungranted extraction when the hull is gone.
  // Once its receipt exists, depletion is owed even if that ore moved away.
  const playerGrant = record.player ? require("./playerMiningCargo").apply(record.player) : null;
  if (playerGrant && !playerGrant.success) return playerGrant;
  if (playerGrant?.cancelled) {
    const cancelled = { ...record, status: "cancelled" };
    const saved = write(key, cancelled);
    return saved.success ? { success: true, cancelled: true, data: cancelled } : saved;
  }
  const resource = require("./miningRuntimeState").commitCargoDepletion(record);
  if (!resource.success) return resource;
  const granted = record.cargo ? cargo.apply(record.cargo) : { success: true };
  if (!granted.success) return granted;
  const completed = { ...record, status: "completed" };
  const saved = write(key, completed);
  return saved.success ? { success: true, data: completed, ...(playerGrant ? { inventory: playerGrant.data } : {}) } : saved;
}
// This table persists top-level keys as independent SQLite rows. Keep one
// row per paid operation so a tick never rewrites other fleets' proofs.
function paidScopePath(opID) { return `/paid-corp:${opID}`; }

function miningPose(entity) {
  const vectors = [entity.position, entity.direction, entity.velocity];
  if (!vectors.every(v => v && [v.x, v.y, v.z].every(Number.isFinite))) return null;
  const [position, direction, velocity] = vectors.map(({ x, y, z }) => ({ x, y, z }));
  return { position, direction, velocity };
}

function readPaidScope(opID) {
  if (rearmRollbacks.has(opID)) {
    const restored = restoreRearmScope(opID);
    if (!restored.success) return restored;
  }
  if (typeof opID !== "string" || !/^[1-9]\d*-[1-9]\d*$/.test(opID)) return fail("PAID_MINING_OWNER_INVALID");
  const result = repo.read(TABLE, paidScopePath(opID));
  if (result?.success && result.data && typeof result.data === "object" && !Array.isArray(result.data)) return result;
  if (["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"].includes(result?.errorMsg)) return { success: true, data: {} };
  return fail(result?.errorMsg || "PAID_MINING_READ_FAILED");
}

function admitPaidCorpMining({ entity, moduleID, systemID, targetID, now, durationMs, capacitorBefore, chargeGJ }) {
  if (entity.corpPendingExtraction &&
      !require("./miningNpcOperations").acknowledgeLiveCorpExtraction(entity).success) return fail("CORP_MINING_MIRROR_PENDING");
  const owner = entity.corpIssuedMiningHull;
  const binding = owner?.moduleBindings.find(row => row.projectionID === moduleID);
  const pose = miningPose(entity);
  if (!binding || !pose || ![owner.itemID, owner.characterID, binding.itemID, systemID, targetID, now, durationMs]
    .every(value => Number.isSafeInteger(value) && value > 0) ||
    !Number.isFinite(capacitorBefore) || !Number.isFinite(chargeGJ) || chargeGJ < 0 || capacitorBefore < 0) {
    return fail("PAID_MINING_ADMISSION_INVALID");
  }
  const scope = readPaidScope(owner.opID);
  if (!scope.success) return scope;
  const pth = `${paidScopePath(owner.opID)}/${binding.itemID}`;
  const prior = scope.data[binding.itemID];
  if (prior && prior.phase !== "extracted") {
    const permit = entity.corpPaidMiningReplay?.get(moduleID);
    if (!permit || JSON.stringify(prior) !== JSON.stringify(permit) || prior.phase !== "paid" ||
        prior.ownerInstanceID === native.miningCargoOwnerInstanceID || prior.opID !== owner.opID ||
        prior.characterID !== owner.characterID || prior.issuedHullID !== owner.itemID ||
        prior.issuedModuleID !== binding.itemID || prior.moduleTypeID !== binding.typeID ||
        prior.moduleFlagID !== binding.flagID || prior.systemID !== systemID || prior.targetID !== targetID ||
        prior.durationMs !== durationMs || prior.chargeGJ !== chargeGJ ||
        !Number.isFinite(prior.elapsedMs) || prior.elapsedMs < 0 || prior.remainingMs < 0 ||
        prior.elapsedMs + prior.remainingMs !== durationMs || Math.abs(prior.capacitorGJ - capacitorBefore) > 1e-6) {
      return fail("PAID_MINING_SLOT_PENDING");
    }
    const saved = { ...prior, ownerInstanceID: native.miningCargoOwnerInstanceID, entityID: entity.itemID,
      projectedModuleID: moduleID, resumedAtMs: now, resumedElapsedMs: prior.elapsedMs };
    return { success: true, data: { pth, saved, replay: true, prior } };
  }
  if (entity.corpPaidMiningReplay?.has(moduleID)) return fail("PAID_MINING_PERMIT_STALE");
  if (prior) {
    const extraction = readPaidExtraction(prior);
    // A slot closed as extracted from a stale-dropped (cancelled) receipt is a
    // terminal with no ore, not an unconfirmed completion: a fresh extraction may admit.
    const dropped = prior.phase === "extracted" && extraction?.status === "cancelled";
    if (prior.opID !== owner.opID || prior.characterID !== owner.characterID ||
        prior.issuedHullID !== owner.itemID || prior.issuedModuleID !== binding.itemID ||
        prior.moduleTypeID !== binding.typeID || prior.moduleFlagID !== binding.flagID ||
        prior.ownerInstanceID !== native.miningCargoOwnerInstanceID ||
        prior.admittedAtMs + prior.durationMs > now || (!dropped && extraction?.status !== "completed") ||
        extraction.commandID !== prior.extractionKey) return fail("PAID_MINING_COMPLETION_PENDING");
  }
  if (capacitorBefore < chargeGJ) return fail("NOT_ENOUGH_CAPACITOR");
  const saved = { phase: "paid", opID: owner.opID, characterID: owner.characterID,
    issuedHullID: owner.itemID, issuedModuleID: binding.itemID, moduleTypeID: binding.typeID,
    moduleFlagID: binding.flagID, entityID: entity.itemID, projectedModuleID: moduleID,
    ownerInstanceID: native.miningCargoOwnerInstanceID, systemID, targetID, admittedAtMs: now, durationMs,
    extractionKey: `corp-paid:${owner.opID}:${binding.itemID}:${native.miningCargoOwnerInstanceID}:${now}`,
    ...(prior ? { extractionRowKey: prior.extractionRowKey || prior.extractionKey } : {}),
    elapsedMs: 0, remainingMs: durationMs, chargeGJ, capacitorGJ: capacitorBefore - chargeGJ, pose };
  repo.ensureTable(TABLE);
  const written = repo.write(TABLE, pth, saved);
  if (!written.success) return written;
  const fence = repo.flushTableSync(TABLE, { caller: "mining.paidAdmission" });
  return fence?.success ? { success: true, data: { pth, saved } } : (fence || fail("PAID_MINING_ADMISSION_PENDING"));
}

function checkpointPaidCorpMining(entity, effect, now, capacitorGJ) {
  if (effect.corpRepeatAwaitingCustody) return;
  const active = effect.corpPaidMining;
  const saved = active.saved;
  const clockOrigin = saved.resumedAtMs ? saved.resumedAtMs - saved.resumedElapsedMs : saved.admittedAtMs;
  if (effect.targetID !== saved.targetID || effect.moduleID !== saved.projectedModuleID ||
      effect.nextCycleAtMs !== clockOrigin + saved.durationMs) return;
  const elapsedMs = Math.max(0, Math.min(saved.durationMs, now - clockOrigin));
  if (elapsedMs <= saved.elapsedMs || !Number.isFinite(capacitorGJ) || capacitorGJ < 0) return;
  const pose = miningPose(entity);
  if (!pose) return;
  // Active Scene ticks own elapsed time. A cold boot wall clock cannot
  // advance this existing paid interval. The repo batches tick writes.
  const progress = { ...saved, capacitorGJ, elapsedMs, remainingMs: saved.durationMs - elapsedMs, pose };
  const result = repo.write(TABLE, active.pth, progress);
  if (result?.success) active.saved = progress;
}

function readPaidExtraction(saved) {
  const read = repo.read(TABLE, "/" + (saved.extractionRowKey || saved.extractionKey));
  return read?.success ? read.data : null;
}

function readCompletedCorpExtraction(slot) {
  if (!slot || (slot.phase !== "paid" && slot.phase !== "extracted") ||
      (slot.phase === "extracted" && slot.remainingMs !== 0)) return null;
  const receipt = readPaidExtraction(slot);
  // A process can stop after committing Native ore but before the timer's
  // terminal marker. The exact extraction receipt is the completion proof.
  return receipt?.status === "completed" && receipt.commandID === slot.extractionKey &&
    receipt.actorID === slot.entityID && receipt.resourceID === slot.targetID && receipt.systemID === slot.systemID &&
    receipt.state?.lastCargoCommit === receipt.commandID ? receipt : null;
}

// A paid intent that went stale was dropped as a cancelled tombstone: it granted
// no ore and debited no rock. The slot it belongs to was closed as extracted with
// that cancelled receipt, which is a terminal with nothing to deliver -- not a
// completion proof that is still missing.
function readDroppedCorpExtraction(slot) {
  if (!slot || slot.phase !== "extracted" || slot.remainingMs !== 0) return null;
  const receipt = readPaidExtraction(slot);
  return receipt?.status === "cancelled" && receipt.commandID === slot.extractionKey &&
    receipt.actorID === slot.entityID && receipt.resourceID === slot.targetID && receipt.systemID === slot.systemID
    ? receipt : null;
}

function finishPaidCorpMining(paid) {
  if (!paid) return;
  const record = readPaidExtraction(paid.saved);
  // A stale-dropped (cancelled) intent granted and debited nothing: the slot
  // closes as extracted with no ore instead of staying 'paid' and replaying.
  const dropped = record?.status === "cancelled";
  if ((!dropped && record?.status !== "completed") || record.commandID !== paid.saved.extractionKey) return;
  const terminal = { ...paid.saved, phase: "extracted", elapsedMs: paid.saved.durationMs, remainingMs: 0 };
  const saved = repo.write(TABLE, paid.pth, terminal);
  if (saved?.success) repo.flushTableSync(TABLE, { caller: "mining.paidCompletion" });
}

function readPriorCorpMining(opID) {
  const loaded = readPaidScope(opID);
  if (!loaded.success) return loaded;
  const previous = Object.values(loaded.data).filter(record => record?.phase === "paid" &&
    record.ownerInstanceID !== native.miningCargoOwnerInstanceID);
  if (previous.length && !bootCargoReconciled) {
    const reconciled = reconcile();
    if (!reconciled.success) return reconciled;
  }
  return { success: true, data: previous.filter(slot => !readCompletedCorpExtraction(slot)) };
}

// Closes every slot a PREVIOUS boot left 'paid' with no completion proof. A paid slot is one laser cycle whose
// capacitor was charged but whose ore was not granted and whose rock was not debited (both happen at the cycle's
// extraction commit), so closing it loses no mined ore: the journal's own cancelled tombstone is written (the shape
// dropStaleIntent uses) and finishPaidCorpMining then closes the slot as extracted, exactly as for a stale drop.
// A completed receipt is never touched; a pending or unexpected one stops the close (nothing is invented).
function closePriorPaidCorpMining(opID, { reason = "close" } = {}) {
  if (rearmRollbacks.has(opID)) return fail("PAID_MINING_REARM_PENDING");
  const scope = readPaidScope(opID);
  if (!scope.success) return scope;
  if (rearmRollbacks.has(opID)) return fail("PAID_MINING_REARM_PENDING");
  const previous = Object.values(scope.data).filter(slot => slot?.phase === "paid" &&
    slot.ownerInstanceID !== native.miningCargoOwnerInstanceID);
  if (previous.length && !bootCargoReconciled) {
    const reconciled = reconcile();
    if (!reconciled.success) return reconciled;
  }
  const closed = [];
  for (const slot of previous) {
    if (readCompletedCorpExtraction(slot)) continue;
    const key = slot.extractionRowKey || slot.extractionKey;
    const receipt = readPaidExtraction(slot);
    // From a module's 2nd cycle on, every slot shares ONE receipt row (extractionRowKey); this cycle's intent is only written at
    // its end, so a mid-cycle slot finds the PREVIOUS cycle's terminal receipt there. That receipt proves nothing for this slot
    // (the earlier slot was replaced): it is overwritten with the tombstone, as commit() does when a cycle ends.
    const earlierCycle = Boolean(slot.extractionRowKey) && (receipt?.status === "completed" || receipt?.status === "cancelled") &&
      receipt.commandID !== slot.extractionKey;
    if (receipt && !earlierCycle && (receipt.status !== "cancelled" || receipt.commandID !== slot.extractionKey)) {
      return fail(receipt.status === "pending" ? "PAID_MINING_RECEIPT_PENDING" : "PAID_MINING_RECEIPT_UNEXPECTED");
    }
    if (!receipt || earlierCycle) {
      const tombstone = write(key, { status: "cancelled", commandID: slot.extractionKey, actorID: slot.entityID,
        resourceID: slot.targetID, systemID: slot.systemID });
      if (!tombstone.success) return tombstone;
    }
    finishPaidCorpMining({ saved: slot, pth: `${paidScopePath(opID)}/${slot.issuedModuleID}` });
    const after = readPaidScope(opID);
    const now = after.success ? after.data[slot.issuedModuleID] : null;
    if (now?.phase !== "extracted" || now.remainingMs !== 0) return fail("PAID_MINING_CLOSE_PENDING");
    log.warn(`[Mining] ${reason}: paid slot closed without ore: op ${opID} character ${slot.characterID} hull ${slot.issuedHullID} ` +
      `module ${slot.issuedModuleID} system ${slot.systemID} target ${slot.targetID} ` +
      `elapsed ${Math.round(slot.elapsedMs || 0)}/${slot.durationMs} ms; no ore granted, no rock debited`);
    closed.push({ characterID: slot.characterID, issuedHullID: slot.issuedHullID, issuedModuleID: slot.issuedModuleID,
      systemID: slot.systemID, targetID: slot.targetID, elapsedMs: slot.elapsedMs, durationMs: slot.durationMs });
  }
  return { success: true, data: closed };
}

function hasUnfinishedPriorCorpMining(opID) {
  const prior = readPriorCorpMining(opID);
  return !prior.success || prior.data.length > 0;
}

// A kept intent whose rock row moved is no longer owed: its ore was never granted, and its
// depletion would land on another writer's state. Drop it as a cancelled tombstone (the journal's
// existing shape for a dropped intent) so its resource and actor no longer block later commits.
function dropStaleIntent(key, record) {
  log.warn(`[Mining] stale cargo intent dropped: ${key} ` +
    `(rock ${record.systemID}:${record.resourceID} advanced while its save was pending); ` +
    "no ore granted, no rock debited");
  const cancelled = { ...record, status: "cancelled" };
  const saved = write(key, cancelled);
  return saved.success
    ? { success: true, duplicate: true, cancelled: true, stale: true, data: clone(cancelled) }
    : saved;
}
function reconcileResource(systemID, resourceID) {
  pendingIndex();
  for (const [key, record] of pendingByResource.get(`${Number(systemID)}:${Number(resourceID)}`) || []) {
    const result = settle(key, record);
    if (!result.success) return result;
  }
  return { success: true };
}
function reconcileActor(entityID) {
  pendingIndex();
  for (const [key, record] of pendingByActor.get(Number(entityID)) || []) {
    const result = settle(key, record);
    if (!result.success) return result;
  }
  return native.reconcileMiningCargoWreckTransfers(entityID);
}
function reconcile() {
  for (const [key, record] of Object.entries(records())) {
    if (record.status !== "pending") continue;
    const result = settle(key, record);
    if (!result.success) return result;
  }
  const wrecks = native.reconcileMiningCargoWreckTransfers();
  if (!wrecks.success) return wrecks;
  if (!readPreviousCorpCustody()) return fail("CORP_MINING_CUSTODY_RECOVERY_PENDING");
  if (!retainedPaidHolds) {
    const retained = readRetainedPaidMiningHolds();
    if (!retained.success) return retained;
    retainedPaidHolds = retained.data;
  }
  const retired = native.retirePreviousMiningCargoOwners(restoredCorpCargo, retainedPaidHolds);
  if (retired.success) bootCargoReconciled = true;
  return retired;
}
// LU: stock never removes a completed record. An NPC ship gets a new ID at each spawn, so the table grew to the
// limit in commit() and every new laser was refused, a player's too. Each NPC commit now looks at the next PRUNE_LOOK
// records and removes the dead ones; the deletes go to disk with that commit's own save. Only commit() reads a
// completed NPC record again, for a later cycle of the same ship and module, so it is dead when that ship is gone: its
// key has the mark of an earlier run, or its ship has no Native row (no ID is given twice in a run). Kept: pending and
// cancelled records, a record whose last save timed out, player records, and the paid records and slots of corporation
// ops, which the custody credit and closePriorPaidCorpMining read. A failure stops the clean-up, never the commit.
const PRUNE_LOOK = 25;
const PRODUCER_LIMIT = 100000;
let pruneKeys = [];
let pruneStopped = false;
function isDeadNpcRecord(key, record) {
  if (record?.status !== "completed" || record.player || uncertainIntents.has(key) ||
      !String(record.commandID).startsWith(`npc-mining:${key}:`)) return false;
  const run = key.split(":").length === 3 ? key.split(":")[0] : null;
  return (run !== null && run !== native.miningCargoOwnerInstanceID) || !native.getNativeEntity(record.actorID);
}
function pruneDeadNpcRecords(currentKey) {
  if (pruneStopped) return;
  try {
    const root = records();
    if (!pruneKeys.length) pruneKeys = Object.keys(root).reverse();
    for (let looked = 0; looked < PRUNE_LOOK && pruneKeys.length; looked += 1) {
      const key = pruneKeys.pop();
      if (key === currentKey || !isDeadNpcRecord(key, root[key])) continue;
      const removed = repo.remove(TABLE, `/${key}`);
      if (!removed?.success) throw new Error(removed?.errorMsg || "REMOVE_FAILED");
    }
  } catch (error) {
    pruneStopped = true;
    log.warn(`[Mining] clean-up of old cargo records stopped until the next start: ${error?.message}`);
  }
}
function commit({ scene, entity, target, state, moduleID, cycleMs, transferred, mined, wasted, critical = 0, player = null, paid = null }) {
  const actorRecovery = reconcileActor(entity.itemID);
  if (!actorRecovery.success) return actorRecovery;
  if (paid && (paid.saved.ownerInstanceID !== native.miningCargoOwnerInstanceID || paid.saved.entityID !== entity.itemID ||
      paid.saved.projectedModuleID !== moduleID || paid.saved.targetID !== target.itemID || paid.saved.systemID !== scene.systemID)) {
    return fail("PAID_MINING_EXTRACTION_WRONG_OWNER");
  }
  const key = (paid?.saved.extractionRowKey || paid?.saved.extractionKey) || `${player ? "player:" : entity.transient ? native.miningCargoOwnerInstanceID + ":" : ""}${entity.itemID}:${moduleID}`;
  const old = records()[key];
  if (old && paid && old.commandID === paid.saved.extractionKey) {
    if (old.resourceID !== Number(target.itemID)) return fail("PAID_MINING_EXTRACTION_WRONG_RESOURCE");
    const settled = settle(key, old);
    return settled.success ? { ...settled, duplicate: true } : settled;
  }
  if (old && old.cycleMs >= cycleMs) {
    if (old.cycleMs !== cycleMs || old.resourceID !== Number(target.itemID)) return fail("MINING_CYCLE_STALE");
    const result = settle(key, old);
    return result.success ? { ...result, duplicate: true } : result;
  }
  const recovered = reconcileResource(scene.systemID, target.itemID);
  if (!recovered.success) return recovered;
  // The producer cannot replace its previous unfinished obligation.
  if (old?.status === "pending") {
    const result = settle(key, old);
    if (!result.success) return result;
  }
  const commandID = paid?.saved.extractionKey || `${player ? "player" : "npc"}-mining:${key}:${cycleMs}`;
  if (![transferred, mined, wasted, critical].every(n => Number.isSafeInteger(n) && n >= 0) || mined + wasted > state.remainingQuantity) return fail("MINING_QUANTITY_INVALID");
  if (player && (!Number.isSafeInteger(player.characterID) || player.characterID <= 0 ||
      !Number.isSafeInteger(player.flagID) || transferred !== mined + critical)) return fail("MINING_PLAYER_GRANT_INVALID");
  const prepared = !player && transferred > 0 ? cargo.prepareGrant(entity, state.yieldTypeID, transferred, commandID) : { success: true, data: null };
  if (!prepared.success) return prepared;
  const record = { status: "pending", commandID, actorID: Number(entity.itemID),
    resourceID: Number(target.itemID), systemID: Number(scene.systemID), cycleMs,
    previousState: clone(state), state: { ...clone(state),
      remainingQuantity: Math.max(0, state.remainingQuantity - mined - wasted),
      updatedAtMs: cycleMs, lastCargoCommit: commandID },
    transferred, mined, wasted, critical, cargo: prepared.data,
    ...(player ? { player: { characterID: player.characterID, shipID: Number(entity.itemID),
      flagID: player.flagID, typeID: state.yieldTypeID, quantity: transferred, receiptKey: commandID } } : {}) };
  const checked = require("./miningRuntimeState").commitCargoDepletion(record, { validateOnly: true });
  if (!checked.success) return checked;
  // A player's save stays small (it may pass a busy queue), so it prunes only when the table is full.
  if (!player || Object.keys(records()).length >= PRODUCER_LIMIT) pruneDeadNpcRecords(key);
  if (Object.keys(records()).length >= PRODUCER_LIMIT && !old) return fail("MINING_PRODUCER_CAPACITY");
  const saved = write(key, record);
  return saved.success ? settle(key, record) : saved;
}
function extractPlayer(input) {
  const settled = commit({ ...input, player: input.player || {} });
  if (!settled.success || settled.cancelled) return { success: false, pending: settled.pending === true,
    errorMsg: settled.errorMsg || "MINING_EXTRACTION_CANCELLED" };
  return { success: true, duplicate: settled.duplicate, data: { ...(settled.inventory || { changes: [] }),
    intent: settled.data, committedMiningDelta: settled.data } };
}
module.exports = { commit, extractPlayer, reconcile, reconcileActor, reconcileResource, listRecords: records,
  readLiveCorpExtractionHold, commitPaidCorpRearm, rebindPaidMiningHold, readRetainedPaidMiningHolds, completedMiningHolds, admitPaidCorpMining, checkpointPaidCorpMining, hasUnfinishedPriorCorpMining, closePriorPaidCorpMining, readPriorCorpMining, finishPaidCorpMining };
