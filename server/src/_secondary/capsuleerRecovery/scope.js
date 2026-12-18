"use strict";

// Owner scope, 3 October 2026. An NPC hull does not imply a capsuleer. The
// alliance war (allianceAi) is an off-by-default proof of concept, not LU.
const COVERED = new Set(["livingUniverse"]);
const EXCLUDED = Object.freeze(["beltRat", "mission", "site", "dungeon", "ambientMining",
  "triglavian", "drifter", "imperialProcession"]);
const DEFERRED = Object.freeze(["industrialHirelings"]);
function covers(ownerKind) { return COVERED.has(String(ownerKind || "")); }
module.exports = { covers, EXCLUDED, DEFERRED };
