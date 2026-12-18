"use strict";

// Importing observations must not load the engine or create a scene. The engine
// publishes its adapter once loaded; an unstarted process has no observations.
let liveRuntime = null;
function bindRuntimeObservation(runtime) {
  liveRuntime = runtime;
}
function createRuntimeObservation(readRuntime) {
  return Object.freeze({
    listLoadedSolarSystemIDs() {
      return readRuntime()?.listLoadedSolarSystemIDs() || [];
    },
    getLastRuntimeTickSummary() {
      return readRuntime()?.getLastRuntimeTickSummary() || null;
    },
    getRecentRuntimeTickSummaries(limit = 120) {
      return readRuntime()?.getRecentRuntimeTickSummaries(limit) || [];
    },
    listSolarSystemTickSnapshots() {
      const runtime = readRuntime();
      if (!runtime) return [];
      const publicIDs = new Set(runtime.listLoadedSolarSystemIDs());
      return [...runtime.scenes.values()]
        .filter((scene) => scene.sceneKind === "solarSystem" && publicIDs.has(scene.systemID))
        .map((scene) => ({
          systemID: scene.systemID,
          timeDilation: typeof scene.getTimeDilation === "function" ? scene.getTimeDilation() : scene.timeDilation,
          lastWallclockTickAt: scene.lastWallclockTickAt,
          simTimeMs: scene.simTimeMs,
          lastTickWorkMs: scene._lastTickWorkMs,
          recentTickWorkMs: (scene._recentTickWorkMs || []).slice(-120),
          recentFactors: (scene._recentFactors || []).slice(-120),
        }));
    },
  });
}
module.exports = {
  bindRuntimeObservation,
  createRuntimeObservation,
  observation: createRuntimeObservation(() => liveRuntime),
};
