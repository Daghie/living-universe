"use strict";

// The job, its debit and the treasury sink share the economy's source
// checkpoint. A lost reply retains the after-image in memory; a cold retry
// sees either all three or none. No copying deadline exists before this fence.
function createCopyInstallation({ quote, accountFor, checkpoint, treasury }) {
  async function reserve(job, nowMs) {
    const hold = reason => { job.lastError = reason; job.updatedAtMs = nowMs; return false; };
    if (!job.installationQuote) {
      try {
        const cost = quote({ blueprintTypeID: job.blueprintTypeID, stationID: job.stationID, copyRuns: job.copyRuns });
        const amountCents = treasury.cents(cost.totalCost);
        if (!Number.isSafeInteger(amountCents) || amountCents < 0) throw Error("COPY_INSTALLATION_COST_INVALID");
        job.installationQuote = structuredClone(cost);
      } catch (error) { return hold(`copy-installation-cost-unavailable: ${error.message}`); }
    }
    const amountCents = treasury.cents(job.installationQuote.totalCost);
    if (!job.installationReceipt) {
      const account = accountFor(job, nowMs);
      if (!account) return hold("waiting-for-faction-copying-wallet");
      const cashCents = treasury.cents(account.cashISK);
      const spendableCents = treasury.spendable(account);
      if (spendableCents < amountCents) {
        return hold(`waiting-for-copy-installation-ISK: needs ${amountCents / 100}, wallet ${cashCents / 100}, ` +
          `spendable ${spendableCents / 100}, emergency ${Math.max(0, cashCents - spendableCents) / 100}`);
      }
      treasury.noteSink(account, "tax", amountCents, nowMs);
      account.cashISK = (cashCents - amountCents) / 100;
      account.industryCopyInstallationISK = (treasury.cents(account.industryCopyInstallationISK) + amountCents) / 100;
      account.updatedAtMs = nowMs;
      job.installationReceipt = { receiptID: `faction-copy-installation:${job.jobID}`,
        jobID: job.jobID, corporationID: job.corporationID, factionID: account.factionID,
        stationID: job.stationID, amountISK: amountCents / 100, paidAtMs: nowMs };
    }
    const receipt = job.installationReceipt;
    if (receipt.jobID !== job.jobID || receipt.corporationID !== job.corporationID ||
        receipt.stationID !== job.stationID || treasury.cents(receipt.amountISK) !== amountCents) {
      throw Error("COPY_INSTALLATION_RECEIPT_COLLISION");
    }
    try {
      if (await checkpoint(job) !== true) return hold("copy-installation-checkpoint-pending");
    } catch (error) { return hold(`copy-installation-checkpoint-pending: ${error.message}`); }
    return true;
  }
  return { reserve };
}

module.exports = { createCopyInstallation };
