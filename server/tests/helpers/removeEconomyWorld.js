"use strict";

// A fresh economy world has no state AND no source journal. The journal is always written (the X-Eve
// kernel has no switch), so removing the state alone leaves a journal from a "newer" world behind.
module.exports = function removeEconomyWorld() {
  const stateStore = require("../../src/space/npc/ambientTraffic/livingEconomyState");
  const database = require("../../src/gameStore");
  stateStore.removeState();
  for (const row of ["/meta", "/eventsByID"]) database.remove("livingEconomyEventJournal", row);
};
