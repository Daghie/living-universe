"use strict";

// #585 option A (owner order 19 Nov 2026, b29): NPC lock balance, an easier early PvE.
// The owner's real-client row (19 Nov) showed honest locks: the EVE formula, which lets a frigate rat lock a
// Rifter in 1.5 s and a sentry gun lock anything in a flat 2.0 s (sentries carry no scan resolution in the SDE).
// With livingNpcLockBalanceEnabled on, for a lock whose SOURCE is an NPC (native NPC ship: rats, sentries,
// towers, Living Universe pilots):
//   - an NPC with no scan resolution (sentry guns, sentry towers) locks by the target's size, as a
//     frigate-class sensor of FRIGATE_CLASS_SCAN_RESOLUTION would: same formula, 40000 / (scanRes x asinh(sig)^2);
//   - no NPC lock takes less than FLOOR_MS.
// A player's own locks never come here (a player ship has a session). Off = the stock formula unchanged.
//
// Frigate-class scan resolution 500 mm (the owner's ~4.4 s Rifter / ~4.2 s Venture), formula output:
//   Rifter (sig 35)    4.43 s | Venture (sig 40)    4.17 s      (SDE signature radius, attribute 552)
//   Rupture (sig 125)  2.62 s | Raven (sig 410)     1.78 s -> 2.5 s floor
//
// Cost (docs/LU-DEVELOPMENT.md): one cached-config property read + one compare per lock REQUEST (and per
// pending-lock rebase); no tick, loop, poll or save.
//
//   lockDurationMs(source, scanResolution, signatureRadius) -> null (stock formula) or the NPC lock time in ms.

const path = require("path");

const FLOOR_MS = 2_500;
const FRIGATE_CLASS_SCAN_RESOLUTION = 500;

function enabled() {
  return require(path.join(__dirname, "../config")).livingNpcLockBalanceEnabled === true;
}

function isNpcSource(entity) {
  return Boolean(entity) && typeof entity === "object" && entity.nativeNpc === true && !entity.session;
}

// Which NPC locks the 2.5 s floor applies to. Owner option A (19 Nov): every NPC, including the stock NPC
// cruisers and battleships with a fast sensor (some lock a Rifter under 2.5 s today). Should the owner pick an
// exemption for NPC cruisers/battleships instead, this is the one place to test the source's hull class.
function floorApplies(_source) {
  return true;
}

function lockDurationMs(source, scanResolution, signatureRadius) {
  if (!isNpcSource(source) || !enabled()) return null;
  const resolution = Number(scanResolution) > 0 ? Number(scanResolution) : FRIGATE_CLASS_SCAN_RESOLUTION;
  const logTerm = Math.asinh(Math.max(Number(signatureRadius) || 1, 1));
  const formulaMs = 40_000_000 / resolution / logTerm ** 2;
  return floorApplies(source) ? Math.max(FLOOR_MS, formulaMs) : formulaMs;
}

module.exports = { lockDurationMs, FLOOR_MS, FRIGATE_CLASS_SCAN_RESOLUTION, _testing: { isNpcSource, enabled, floorApplies } };
