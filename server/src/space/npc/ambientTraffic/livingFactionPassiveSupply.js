"use strict";
// Historical policy quantities remain readable by migration tooling. The owner
// stopped both free-material sources on 3 October 2026; only delivered mining,
// reprocessing, salvage flights, purchases and manufacturing may supply inputs.
const SALVAGE_START = 5000;
const PI_PER_MINUTE = 10;
const PI_CAP = 5000;

function process() {
  // Keep the pulse stage and all old markers/receipts. Deleting a marker would
  // reopen an old entitlement on a downgrade or conceal cleanup provenance.
  return { success: true, disabled: true };
}
module.exports = { process, SALVAGE_START, PI_PER_MINUTE, PI_CAP };
