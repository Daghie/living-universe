"use strict";

// b31 id-reuse guard (G1 + G2; R21 OK on NOTE-b31-mining-cycle-id-reuse-audit-20261124): after a STALE or ADOPTED custody receipt the
// flight's cycle counter jumps past the highest cycle that already carries a custody row for that flight in this population run, so the
// next mint (flight.miningCycleNumber + 1) can never reuse a cycle whose receipt exists. Once per flight-run per boot (`checked`),
// only ever raises, runs AFTER the salt/adopt decision (it reads `result`), a failed lookup changes nothing.
function raiseCycleFloor({ deposit, result, checked, flightOf, highestMiningCycle, markDirty, warn }) {
  if (!(result && (result.staleReceipt === true || result.collisionAdopted === true))) return false;
  const match = /^(.+):mining:(\d+):(\d+)$/.exec(String(deposit && deposit.cycleID || ""));
  const flight = match && flightOf(deposit.assignedFlightID);
  if (!flight) return false;
  const seen = `${match[1]}:${match[2]}`;
  if (checked.has(seen)) return false;
  checked.add(seen);
  let highest = Number.parseInt(match[3], 10);
  try { highest = Math.max(highest, highestMiningCycle(match[1], match[2])); }
  catch (_lookupError) { /* keep the deposit's own cycle as the floor */ }
  const current = Math.max(0, Number.parseInt(flight.miningCycleNumber, 10) || 0);
  if (current >= highest) return false;
  flight.miningCycleNumber = highest;
  markDirty(flight);
  try { warn(`[LivingEconomy] mining cycle counter raised flight=${flight.flightID} run=${match[2]} to ${highest} (a custody receipt already exists up to that cycle)`); }
  catch (_logError) { /* diagnostic only */ }
  return true;
}

// R22 finding (24 Nov): a flight reuses its manifest until depositedAtMs is set, and every completion used to RE-STAMP completedAtMs, so a
// same-cargo re-delivery could look 'newer' than its own receipt and be salted (a second credit). The FIRST completion time is kept on the
// manifest (firstCompletedAtMs, never overwritten, initialised from an existing completedAtMs for manifests saved before this field) and is the
// cycle time the deposit and the custody guard use. completedAtMs itself keeps its old meaning (latest completion) for everything else.
function stampCompleted(manifest, nowMs) {
  if (!(Number(manifest.firstCompletedAtMs) > 0)) manifest.firstCompletedAtMs = Number(manifest.completedAtMs) > 0 ? manifest.completedAtMs : nowMs;
  manifest.completedAtMs = nowMs;
}
function cycleTime(manifest) {
  const first = Math.floor(Number(manifest && manifest.firstCompletedAtMs));
  if (first > 0) return first;
  const last = Math.floor(Number(manifest && manifest.completedAtMs));
  return last > 0 ? last : 0;
}

module.exports = { raiseCycleFloor, stampCompleted, cycleTime };
