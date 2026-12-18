"use strict";

// A durable source intent precedes the inventory owner's idempotent receipt.
// Recovery finishes that same frozen transfer before another cycle or retirement.
// At most one pending transfer per site; no ever-growing source receipt history.
function createExtraction(d) {
  function recover(instanceID, nowMs, context) {
    const instance = d.read(instanceID);
    const pending = instance?.spawnState?.gasExtraction;
    if (!pending) {
      const sequence = Number(instance?.spawnState?.gasExtractionSequence || 0);
      if (sequence > 0) {
        const retired = d.retire(`gas:${instanceID}:${sequence}`, instance.spawnState.gasExtractionReceipt?.custody);
        if (!retired?.success || retired.durable !== true) return { success: false, errorMsg: retired?.errorMsg || "GAS_RECEIPT_RETIRE_FAILED" };
      }
      return { success: true, recovered: false };
    }
    const grant = d.grant(pending, context);
    if (!grant?.success || grant.durable !== true)
      return { success: false, errorMsg: grant?.errorMsg || "GAS_CARGO_NOT_DURABLE" };
    d.save(instanceID, {
      miningRockRemainingByID: { ...instance.spawnState.miningRockRemainingByID,
        [pending.cloudID]: grant.cancelled ? pending.before : pending.after },
      gasExtractionSequence: pending.sequence,
      gasExtractionReceipt: { receiptKey: pending.receiptKey, custody: pending.custody || null },
      gasExtraction: null,
    }, nowMs);
    const retired = d.retire(pending.receiptKey, pending.custody);
    if (!retired?.success || retired.durable !== true) return { success: false, errorMsg: retired?.errorMsg || "GAS_RECEIPT_RETIRE_FAILED" };
    return { success: true, recovered: true, transfer: pending, grant };
  }
  function transfer(input) {
    const before = d.read(input.instanceID);
    if (before?.spawnState?.gasExtraction) {
      // Finish the old cycle and ask the caller to refresh its scene state. This
      // invocation must never debit another cycle against a stale scene amount.
      const recovered = recover(input.instanceID, input.nowMs);
      return { ...recovered, replayed: true };
    }
    if (!before) return { success: false, errorMsg: "GAS_SITE_MISSING" };
    const retired = recover(input.instanceID, input.nowMs);
    if (!retired.success) return retired;
    const recorded = before.spawnState?.miningRockRemainingByID?.[input.cloudID];
    if (recorded !== undefined && Number(recorded) !== input.before)
      return { success: true, replayed: true, transfer: { after: Number(recorded) } };
    const source = d.source?.(before, input.cloudID, input);
    if (d.source && (!source || source.typeID !== input.typeID ||
      !Number.isFinite(source.remainingQuantity) || source.remainingQuantity !== input.before))
      return { success: false, errorMsg: "GAS_SOURCE_MISMATCH" };
    if (!Number.isSafeInteger(input.quantity) || input.quantity < 0 ||
      input.quantity === 0 && !input.custody ||
      !Number.isFinite(input.before) || !Number.isFinite(input.debit) ||
      input.debit > input.before || input.debit <= 0)
      return { success: false, errorMsg: "GAS_EXTRACTION_OUT_OF_RANGE" };
    const sequence = Number(before.spawnState?.gasExtractionSequence || 0) + 1;
    if (!Number.isSafeInteger(sequence) || sequence < 1)
      return { success: false, errorMsg: "GAS_RECEIPT_SEQUENCE_INVALID" };
    const pending = { sequence, receiptKey: `gas:${input.instanceID}:${sequence}`,
      cloudID: String(input.cloudID), typeID: input.typeID, quantity: input.quantity,
      ownerID: input.ownerID, shipID: input.shipID, flagID: input.flagID,
      custody: input.custody || null,
      before: input.before, after: input.before - input.debit, atMs: input.nowMs };
    d.save(input.instanceID, { gasExtraction: pending }, input.nowMs);
    return recover(input.instanceID, input.nowMs);
  }
  return { recover, transfer };
}

module.exports = { createExtraction };
