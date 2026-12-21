"use strict";

// UPD-01 (owner answer Q-upd-01, option B, 23:06): an update NEVER edits the owner's settings.
// A release lists the settings it RECOMMENDS flipping; after a finished update the CLI only PRINTS
// the exact command to run for each. The list ships EMPTY in 1.0.1 (no recommended flip is carried
// by this release; the 1.0 corp-ops helper is still run by hand, see docs/LU-UPDATE-UPDATE.md).
// An entry: { key, why, command } where command is the full line with <install> filled in by the CLI.
// The owner-edited flip list (option A) is 1.0.2 and is not built here.
const RECOMMENDED_FLIPS = Object.freeze([]);

function flipLines(install, flips = RECOMMENDED_FLIPS) {
  if (!Array.isArray(flips) || flips.length === 0) return [];
  const lines = ["This release recommends these settings changes. The update did not change your settings; run each command yourself, before the first start:"];
  for (const flip of flips) {
    lines.push(`  ${flip.key}: ${flip.why}`);
    lines.push(`    ${String(flip.command).split("<install>").join(install)}`);
  }
  return lines;
}

module.exports = { RECOMMENDED_FLIPS, flipLines };
