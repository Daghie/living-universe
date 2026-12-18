"use strict";

// Refuse to build a population beside a stock ledger that belongs to another one.
//
// The ledger is keyed by actor number and corporation, and it outlives the
// population: its genesis grants, issued fits and spare fits are the only record
// of who was given what. A world that fails to load used to read as "no world",
// `initialize` minted a new one, and the new pilots inherited the old pilots'
// numbers while the goods stayed under the corporations that held them. On
// 2026-09-28 that stranded the stock of 1,639 pilots and grounded them all, and
// nothing said so.
//
// An empty store with an empty ledger is a fresh install and builds normally.
// Only "no usable world, but the ledger has been through genesis" refuses.
//
// `reset` throws away a perfectly good population and rebuilds one with actor
// numbers from 1, which is the same collision reached by an operator action, so it
// asks the same question and honours the same override.

const REBUILD_ENV = "EVEJS_LIVING_UNIVERSE_ALLOW_REBUILD_WITH_LEDGER";

function populationIsEmpty(persisted) {
  return Object.keys((persisted && persisted.actors) || {}).length === 0 &&
    Object.keys((persisted && persisted.flights) || {}).length === 0;
}

function describeCause(status) {
  const reason = status && status.lastError;
  return reason
    ? `there is no usable saved population (${reason})`
    : "no saved population was found";
}

function resetRefusalMessage() {
  return "[LivingUniverse] Refusing to reset the population: the corporation stock ledger already " +
    "holds granted and issued ships. A reset rebuilds the population with actor numbers from 1, so the " +
    "new pilots would inherit the old pilots' stock and the rest would stay stranded under their " +
    "corporations. To deliberately reset beside the existing ledger, set " +
    `${REBUILD_ENV}=1 for one start and run the reset again.`;
}

function refusalMessage(status) {
  return "[LivingUniverse] Refusing to start: " + describeCause(status) + ", but the corporation " +
    "stock ledger already holds granted and issued ships. Building a new population now would " +
    "hand the existing stock to pilots who do not match it and ground them. " +
    "Recover by restoring the game store (gamestore.sqlite and its -wal/-shm) from the backup taken " +
    "before the last upgrade, then start again. To deliberately start a new population beside the " +
    `existing ledger, set ${REBUILD_ENV}=1 for one start and accept that the old stock stays ` +
    "under its old corporations.";
}

// `ledgerHasHistory` is a function so a fresh install never opens the ledger.
// `action` is "start" (the default) when initialize builds a world, "reset" when an
// operator replaces a loaded one; it only changes what the refusal says.
function assertWorldMayBeBuilt({ persisted, status = null, ledgerHasHistory, env = process.env, action = "start" } = {}) {
  if (!populationIsEmpty(persisted)) return { refused: false, reason: "saved-population-present" };
  if (typeof ledgerHasHistory !== "function" || !ledgerHasHistory()) {
    return { refused: false, reason: "fresh-install" };
  }
  if (env && String(env[REBUILD_ENV] || "") === "1") {
    return { refused: false, reason: "operator-authorized-rebuild" };
  }
  const error = new Error(action === "reset" ? resetRefusalMessage() : refusalMessage(status));
  error.code = "LIVING_UNIVERSE_SAVED_WORLD_UNUSABLE_WITH_LEDGER";
  throw error;
}

module.exports = { REBUILD_ENV, assertWorldMayBeBuilt, refusalMessage, resetRefusalMessage };
