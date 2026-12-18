"use strict";
const path = require("path");
const { createHunterReportRelay } = require(path.join(__dirname, "./hunterReportRelay"));
const { sceneTime, rebaseReport } = require("./livingHuntClock");
const relay = createHunterReportRelay();

module.exports = {
  tick({ runtime: spaceRuntime, nowMs, pass }) {
    if (!pass.has("livingState")) return;
    const runtime = require(path.join(__dirname, "./livingUniverseRuntime"));
    const { hunterIntel } = require(path.join(__dirname, "../npcBehaviorLoop"));
    const { getControllerByEntityID } = require(path.join(__dirname, "../npcRegistry"));
    relay(pass.get("livingState"), nowMs, runtime.persistence.markFlightDirty, flight => {
      const scene = spaceRuntime.scenes?.get(flight.currentSystemID);
      if (!scene || !flight.materialized) return;
      const sceneNowMs = sceneTime(scene, nowMs);
      for (const id of flight.entityIDs || []) {
        const entity = scene.getEntityByID(id);
        const controller = getControllerByEntityID(id);
        if (!entity || !controller) continue;
        for (const report of [flight.huntReport, flight.receivedHuntReport]) {
          hunterIntel.deliver(scene, entity, controller,
            rebaseReport(report, nowMs, sceneNowMs), sceneNowMs);
        }
      }
    });
  },
};
