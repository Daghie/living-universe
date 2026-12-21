"use strict";

const path = require("node:path");

const database = require(path.join(__dirname, "../../gameStore"));
const log = require(path.join(__dirname, "../../utils/logger"));
const { createImageEdgeRuntime } = require(path.join(
  __dirname,
  "../../edge/image/imageEdgeRuntime",
));
const {
  buildCorporationLogoProjection,
  getPortraitSourcesRevision,
  getRegisteredPortraitSources,
} = require(path.join(
  __dirname,
  "imageRequestResolver",
));

// The pilot directory is read through the named mod API, and only when used.
function pilotDirectory() {
  return require("../../modApi").livingUniversePilotDirectory;
}

// Pilots load after the image process starts and come and go while it runs.
const PORTRAIT_SOURCES_CHECK_MS = 2_000;

let runtime = null;
let startRequested = false;
let unregisterShutdownHook = null;
let portraitSourcesTimer = null;
let sentPortraitSourcesKey = null;
let sendingPortraitSources = false;

function readProjectionTable(tableName) {
  const result = database.read(tableName, "/");
  if (!result.success || !result.data || typeof result.data !== "object") {
    const error = new Error(
      `image edge could not read ${tableName} for its corporation-logo projection: ` +
        `${result.errorMsg || "READ_FAILED"}`,
    );
    error.code = "IMAGE_EDGE_PROJECTION_READ_FAILED";
    throw error;
  }
  return result.data;
}

function buildCurrentCorporationLogoProjection() {
  const projection = buildCorporationLogoProjection(
    readProjectionTable("factions"),
    readProjectionTable("corporations"),
  );
  if (projection.factionIDs.length === 0) {
    const error = new Error(
      "image edge corporation-logo projection contains no factions",
    );
    error.code = "IMAGE_EDGE_PROJECTION_EMPTY";
    throw error;
  }
  return projection;
}

function buildPortraitSources() {
  return {
    ...pilotDirectory().listPortraitSources(),
    ...getRegisteredPortraitSources(),
  };
}

// The pilot revision moves whenever a pilot is added or removed, so a quiet
// check costs two reads and the whole map is only sent after a change.
async function syncPortraitSources(owner) {
  const key = `${pilotDirectory().getPilotNamesRevision()}:${getPortraitSourcesRevision()}`;
  if (sendingPortraitSources || key === sentPortraitSourcesKey || !owner.getSnapshot().ready) {
    return false;
  }
  sendingPortraitSources = true;
  try {
    await owner.setPortraitSources(buildPortraitSources());
    sentPortraitSourcesKey = key;
    try {
      pilotDirectory().publishAssignedPortraitAgents();
    } catch (error) {
      log.warn(`[ImageEdge] could not list assigned portraits: ${error.message}`);
    }
    return true;
  } catch (error) {
    log.warn(`[ImageEdge] could not send pilot portraits: ${error.message}`);
    return false;
  } finally {
    sendingPortraitSources = false;
  }
}

function getRuntime() {
  if (!runtime) {
    runtime = createImageEdgeRuntime({
      corporationLogoProjectionProvider: buildCurrentCorporationLogoProjection,
      portraitSourcesProvider: buildPortraitSources,
    });
  }
  return runtime;
}

module.exports = {
  enabled: true,
  serviceName: "imageServer",
  exec() {
    const owner = getRuntime();
    if (!unregisterShutdownHook) {
      unregisterShutdownHook = database.registerShutdownHook(
        "image-edge",
        () => {
          clearInterval(portraitSourcesTimer);
          portraitSourcesTimer = null;
          return owner.shutdown();
        },
      );
    }
    if (!startRequested) {
      startRequested = true;
      portraitSourcesTimer = setInterval(
        () => void syncPortraitSources(owner),
        PORTRAIT_SOURCES_CHECK_MS,
      );
      portraitSourcesTimer.unref();
      void owner.start().then((status) => {
        log.debug(
          `image edge process pid=${status.pid} listening on ` +
            `http://${status.address.host}:${status.address.port}/`,
        );
      }).catch((error) => {
        log.err(`[ImageEdge] startup failed: ${error.message}`);
      });
    }
    return owner;
  },
  __testing: {
    buildCurrentCorporationLogoProjection,
    buildPortraitSources,
    getRuntime,
    syncPortraitSources,
  },
};
