"use strict";

// Corp rolls and books work only after the dungeon owner accepts its exact result.
function cents(value) {
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value * 100))) return null;
  return Math.round(value * 100);
}

function scope(op, chunk, atMs) {
  return { instanceID: op.target.instanceID, siteID: Number(op.target.siteID), systemID: op.staging.solarSystemID,
    opID: op.opID, chunk, atMs };
}

function createVirtualDungeonCombat({ dungeon, site }) {
  function recover(op, chunk, atMs) {
    const identity = scope(op, chunk, atMs);
    const key = `corp-virtual:${identity.opID}:${identity.chunk}`;
    // Do not open SQLite on every observed chunk when the site has no receipt.
    const live = dungeon.getInstanceRef(identity.instanceID);
    if (!live?.spawnState?.corpCombatOutcomes?.[key]) return null;
    const receipt = dungeon.getPersistedInstance(identity.instanceID)?.spawnState?.corpCombatOutcomes?.[key];
    if (!receipt || Object.entries(identity).some(([name, value]) => receipt.input?.[name] !== value)) return { pending: true };
    const funding = receipt.input?.funding;
    if (!funding || funding.priorValue !== op.target.remainingValue || funding.priorHulls !== op.target.killProgress?.creditedHulls ||
        receipt.cleared !== funding.outcome.cleared) return { pending: true };
    return { ...funding.outcome, settledHulls: funding.resolvedHulls, nativeDebit: funding.nativeDebit,
      issuedLosses: funding.issuedLosses };
  }

  function prepare(op, chunk, atMs) {
    const identity = scope(op, chunk, atMs);
    const saved = dungeon.getInstanceRef(identity.instanceID);
    const current = saved?.spawnState?.corpCombatRoster ? saved : site.admitCorpVirtualRoster(identity);
    const frontier = site.readCorpCombatFrontier(current);
    const progress = op.target.killProgress;
    const total = cents(op.target.value);
    const previousValue = cents(op.target.remainingValue);
    if (!frontier || !progress || (progress.totalHulls !== undefined && progress.totalHulls !== frontier.entries.length) ||
        total === null || previousValue === null || previousValue > total) return null;

    const retired = frontier.entries.filter(entry => entry.phase === "destroyed").length;
    let fundedHulls = 0, ownFundedHulls = 0, totalFunded = 0, ownFunded = 0;
    let priorSharedCeiling = total;
    for (const receipt of Object.values(current.spawnState.corpCombatOutcomes || {})) {
      const input = receipt.input;
      if (!input?.funding) continue;
      const earned = cents(input.funding.outcome?.earned);
      const left = cents(input.funding.outcome?.remainingValue);
      if (earned === null || left === null || !Array.isArray(input.slots)) return null;
      fundedHulls += input.slots.length;
      totalFunded += earned;
      priorSharedCeiling = Math.min(priorSharedCeiling, left);
      if (input.opID === op.opID) {
        ownFundedHulls += input.slots.length;
        ownFunded += earned;
      }
    }
    const ownNativeHulls = progress.creditedHulls - ownFundedHulls;
    const externalUnpricedHulls = retired - fundedHulls - ownNativeHulls;
    const nativeDebit = op.target.canonicalNativeDebit === undefined ? Math.max(0, total - previousValue - ownFunded)
      : cents(op.target.canonicalNativeDebit);
    if (!Number.isSafeInteger(ownNativeHulls) || ownNativeHulls < 0 || externalUnpricedHulls < 0 || nativeDebit === null) return null;
    // The authored site estimate prices previously defeated slots which have
    // no quote. Accepted receipts use their recorded proceeds instead.
    const reserved = Number(BigInt(total) * BigInt(externalUnpricedHulls) / BigInt(frontier.entries.length));
    const available = frontier.entries.length - retired;
    const remaining = Math.max(0, Math.min(previousValue, priorSharedCeiling, total - totalFunded - nativeDebit - reserved));
    if (available > 0 && remaining <= 50) return null;
    return { current, totalHulls: frontier.entries.length, available, retired,
      quotedValue: available ? remaining / 100 : 0, nativeDebit: nativeDebit / 100 };
  }

  function apply(op, chunk, atMs, rolled, prepared = prepare(op, chunk, atMs), issuedLosses = []) {
    if (!prepared) return null;
    const identity = scope(op, chunk, atMs);
    const { current, retired, quotedValue, nativeDebit } = prepared;
    const projected = site.projectCorpVirtualWaveWork(current, rolled.kills);
    if (!projected || projected.slots.length !== rolled.kills || projected.allEncountersCleared !== rolled.cleared) return null;
    const funding = { priorValue: op.target.remainingValue, priorHulls: op.target.killProgress.creditedHulls,
      quotedValue, nativeDebit, resolvedHulls: retired + rolled.kills, outcome: rolled, issuedLosses };
    const accepted = site.acceptCorpVirtualOutcome({ ...identity, slots: projected.slots, funding });
    if (!accepted.success || accepted.receipt.cleared !== rolled.cleared) return null;
    return { ...accepted.receipt.input.funding.outcome, settledHulls: funding.resolvedHulls, nativeDebit,
      issuedLosses: accepted.receipt.input.funding.issuedLosses };
  }

  function requiresObserver(op) {
    return site.hasUnobservedOrdinaryPublishedWave({
      instanceID: op.target.instanceID, siteID: Number(op.target.siteID), systemID: op.staging.solarSystemID,
    });
  }

  return { recover, prepare, apply, requiresObserver };
}

module.exports = { createVirtualDungeonCombat };
