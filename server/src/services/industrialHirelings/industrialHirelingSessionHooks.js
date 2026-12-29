"use strict";

// Living Universe add-on on the stock space sessions: industrial hirelings and
// extensions hear of a scene being watched or left, and of an employer leaving.
const path = require("path");
const log = require(path.join(__dirname, "../../utils/logger"));
const { lazyRequire } = require("../../space/runtime/runtimeModuleBoundary");
const extensions = require(path.join(__dirname, "../../extensions"));
const config = require(path.join(__dirname, "../../config"));
const gates = require(path.join(__dirname, "../../config/subsystemGates"));

function handleIndustrialHirelingSceneObserved(scene, session) {
  extensions.host.notify(extensions.POINTS.SPACE_SCENE_OBSERVED, scene, session);
  if (!gates.isEnabled("industrialHirelings.remoteSites", config)) return;
  try {
    const lifecycle = lazyRequire(
      "../services/industrialHirelings/industrialHirelingSceneLifecycle",
    );
    if (!lifecycle || typeof lifecycle.handleSceneObserved !== "function") {
      return;
    }
    const result = lifecycle.handleSceneObserved(scene, session, {
      nowMs: Date.now(),
    });
    if (result && result.success === false) {
      log.warn(
        `[SpaceRuntime] Industrial hireling scene-observed hook failed for ` +
        `system=${Number(scene && scene.systemID) || 0}: ` +
        `${result.errorMsg || "UNKNOWN_ERROR"}`,
      );
    }
  } catch (error) {
    log.warn(
      `[SpaceRuntime] Industrial hireling scene-observed hook failed for ` +
      `system=${Number(scene && scene.systemID) || 0}: ${error.message}`,
    );
  }
}

function handleIndustrialHirelingSceneUnobserved(scene) {
  extensions.host.notify(extensions.POINTS.SPACE_SCENE_UNOBSERVED, scene);
  if (!gates.isEnabled("industrialHirelings.remoteSites", config)) return;
  try {
    const lifecycle = lazyRequire(
      "../services/industrialHirelings/industrialHirelingSceneLifecycle",
    );
    if (!lifecycle || typeof lifecycle.handleSceneUnobserved !== "function") {
      return;
    }
    const result = lifecycle.handleSceneUnobserved(scene, {
      nowMs: Date.now(),
    });
    if (result && result.success === false) {
      log.warn(
        `[SpaceRuntime] Industrial hireling scene-unobserved hook failed for ` +
        `system=${Number(scene && scene.systemID) || 0}: ` +
        `${result.errorMsg || "UNKNOWN_ERROR"}`,
      );
    }
  } catch (error) {
    log.warn(
      `[SpaceRuntime] Industrial hireling scene-unobserved hook failed for ` +
      `system=${Number(scene && scene.systemID) || 0}: ${error.message}`,
    );
  }
}

function handleEmployerSessionDetaching(session, options) {
  extensions.host.notify(extensions.POINTS.SPACE_SESSION_DETACHING, session, options);

  try {
    const hirelingRuntime = lazyRequire(
      "../services/industrialHirelings/industrialHirelingRuntime",
    );
    if (
      hirelingRuntime &&
      typeof hirelingRuntime.getDefaultIndustrialHirelingRuntime === "function"
    ) {
      const result = hirelingRuntime
        .getDefaultIndustrialHirelingRuntime()
        .handleEmployerSessionDetaching(session, {
          nowMs: Date.now(),
          reason: String(options.lifecycleReason || "space_detach"),
        });
      if (result && result.success === false) {
        log.warn(
          `[SpaceRuntime] Industrial hireling stand-down was incomplete for ` +
          `characterID=${Number(session.characterID) || 0}: ` +
          `${result.errorMsg || "UNKNOWN_ERROR"}`,
        );
      }
    }
  } catch (error) {
    log.warn(
      `[SpaceRuntime] Industrial hireling detach hook failed for ` +
      `characterID=${Number(session.characterID) || 0}: ${error.message}`,
    );
  }
}

module.exports = {
  handleIndustrialHirelingSceneObserved,
  handleIndustrialHirelingSceneUnobserved,
  handleEmployerSessionDetaching,
};
