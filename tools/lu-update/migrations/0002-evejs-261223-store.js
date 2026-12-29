"use strict";

// Marks a world that EveJS 261223.2 may open. The first open by 261223.2 changes the saved medal
// books (shared-schema/upgrades.js addPendingMedalAwards) while the save format number stays 36, so
// only this level makes LU 1.0.2 refuse the world. The step changes no data itself: the game store
// does the medal change at the first start. Keep this file immutable after release.
module.exports = {
  level: 2,
  description: "Mark the world for EveJS 261223.2, so that an older LU version refuses it",
  check() { return { ok: true }; },
  apply() {},
};
