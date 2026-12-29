"use strict";

const path = require("node:path");

const itemCustody = require(path.join(__dirname, "./itemCustody"));
const { getSyncWaitMs } = require(path.join(__dirname, "../../_secondary/persistenceSyncBudget"));

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : fallback;
}

function toFlag(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isInteger(numeric) && numeric >= 0 ? numeric : fallback;
}

function normalizeCommand(command = {}) {
  return {
    actorID: toPositiveInt(command.actorID, 0),
    ownerID: toPositiveInt(command.ownerID, 0),
    itemID: toPositiveInt(command.itemID, 0),
    quantity: toPositiveInt(command.quantity, 0),
    sourceLocationID: toPositiveInt(command.sourceLocationID, 0),
    sourceFlagID: toFlag(command.sourceFlagID, 0),
    destinationLocationID: toPositiveInt(command.destinationLocationID, 0),
    destinationFlagID: toFlag(command.destinationFlagID, 0),
    escrowLocationID: toPositiveInt(command.escrowLocationID, 0),
    idempotencyKey: String(command.idempotencyKey || "").trim(),
    boundedFence: command.boundedFence === true,
  };
}

// Followup1 r2 (F3, R39 1 Dec): the industry install settlement replays every
// custody step from its own durable row and moves items by idempotent receipt,
// so its commands opt into the shared #430 bounded wait. A held worker then
// answers pending within one budget instead of freezing the game thread for
// the full fence; the write stays queued and the retry fences the same receipt
// again (nothing lost, nothing moved twice). A command without the flag keeps
// the full fence -- the job-cancel blueprint refund does.
function fenceOptions(command, caller) {
  if (!command || command.boundedFence !== true) return {};
  const syncWaitMs = getSyncWaitMs();
  return Number.isFinite(syncWaitMs) ? { syncWaitMs, caller } : {};
}

function move(command, sourceLocationID, sourceFlagID, destinationLocationID, destinationFlagID, reason, caller) {
  if (
    !command.actorID ||
    !command.ownerID ||
    !command.itemID ||
    !command.quantity ||
    !sourceLocationID ||
    !destinationLocationID ||
    !command.idempotencyKey
  ) {
    return { success: false, errorMsg: "INDUSTRY_INSTALL_CUSTODY_ROUTE_INVALID" };
  }
  return itemCustody.transfer({
    items: { itemID: command.itemID, quantity: command.quantity },
    from: itemCustody.custodyRef.ownerLocation(
      command.ownerID,
      sourceLocationID,
      sourceFlagID,
    ),
    to: itemCustody.custodyRef.ownerLocation(
      command.ownerID,
      destinationLocationID,
      destinationFlagID,
    ),
    options: fenceOptions(command, caller),
    reason,
    actor: command.actorID,
    idempotencyKey: command.idempotencyKey,
  });
}

function remove(
  command,
  sourceLocationID,
  sourceFlagID,
  reason,
  options = {},
) {
  if (
    !command.actorID ||
    !command.ownerID ||
    !command.itemID ||
    !command.quantity ||
    !sourceLocationID ||
    !command.idempotencyKey
  ) {
    return { success: false, errorMsg: "INDUSTRY_INSTALL_CUSTODY_ROUTE_INVALID" };
  }
  return itemCustody.transfer({
    items: { itemID: command.itemID, quantity: command.quantity },
    from: itemCustody.custodyRef.ownerLocation(
      command.ownerID,
      sourceLocationID,
      sourceFlagID,
    ),
    to: itemCustody.custodyRef.void(),
    options: {
      removeContents: options.removeContents !== false,
      ...fenceOptions(command, options.caller),
    },
    reason,
    actor: command.actorID,
    idempotencyKey: command.idempotencyKey,
  });
}

function stageMaterial(rawCommand = {}) {
  const command = normalizeCommand(rawCommand);
  return move(
    command,
    command.sourceLocationID,
    command.sourceFlagID,
    command.escrowLocationID,
    0,
    itemCustody.CUSTODY_REASON.INDUSTRY_MATERIAL_STAGE,
    "industry.install.material.stage",
  );
}

function returnMaterial(rawCommand = {}) {
  const command = normalizeCommand(rawCommand);
  return move(
    command,
    command.escrowLocationID,
    0,
    command.destinationLocationID,
    command.destinationFlagID,
    itemCustody.CUSTODY_REASON.INDUSTRY_MATERIAL_RETURN,
    "industry.install.material.return",
  );
}

function commitMaterial(rawCommand = {}) {
  const command = normalizeCommand(rawCommand);
  return remove(
    command,
    command.escrowLocationID,
    0,
    itemCustody.CUSTODY_REASON.INDUSTRY_MATERIAL_COMMIT,
    { caller: "industry.install.material.commit" },
  );
}

function stageBlueprint(rawCommand = {}) {
  const command = normalizeCommand(rawCommand);
  return move(
    command,
    command.sourceLocationID,
    command.sourceFlagID,
    command.escrowLocationID,
    0,
    itemCustody.CUSTODY_REASON.INDUSTRY_BLUEPRINT_STAGE,
    "industry.install.blueprint.stage",
  );
}

function returnBlueprint(rawCommand = {}) {
  const command = normalizeCommand(rawCommand);
  return move(
    command,
    command.sourceLocationID || command.escrowLocationID,
    command.sourceFlagID,
    command.destinationLocationID,
    command.destinationFlagID,
    itemCustody.CUSTODY_REASON.INDUSTRY_BLUEPRINT_RETURN,
    "industry.install.blueprint.return",
  );
}

function consumeBlueprint(rawCommand = {}) {
  const command = normalizeCommand(rawCommand);
  return remove(
    command,
    command.sourceLocationID || command.escrowLocationID,
    command.sourceFlagID,
    itemCustody.CUSTODY_REASON.INDUSTRY_BLUEPRINT_CONSUME,
    { removeContents: false, caller: "industry.install.blueprint.consume" },
  );
}

function installBlueprint(rawCommand = {}) {
  const command = normalizeCommand(rawCommand);
  return move(
    command,
    command.escrowLocationID,
    0,
    command.destinationLocationID,
    command.destinationFlagID,
    itemCustody.CUSTODY_REASON.INDUSTRY_BLUEPRINT_INSTALL,
    "industry.install.blueprint.install",
  );
}

function retireReceipts(idempotencyKeys) {
  return itemCustody.retireCommittedReceipts(idempotencyKeys);
}

module.exports = {
  commitMaterial,
  consumeBlueprint,
  installBlueprint,
  retireReceipts,
  returnBlueprint,
  returnMaterial,
  stageBlueprint,
  stageMaterial,
};
