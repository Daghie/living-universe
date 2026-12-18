"use strict";

/**
 * WHICH CLIENT BUILD A STORE'S GENERATED TABLES CAME FROM.
 *
 * CreateDatabase writes <storeRoot>/manifest.json with the build of the SDE it
 * generated the store from. Nothing used to compare that build with the build the
 * installed release serves, so a store made for one client build kept serving its
 * old type, dogma and station tables after an update to a release for the next
 * build. tools/Maintenance/refresh-static-data.js replaces those tables; this
 * module tells the server, the setup scripts and that tool whether it is needed.
 *
 * Dependency-free (fs and path only) like storeRoot.js, so tools can load it
 * without opening the store.
 */

const fs = require("node:fs");
const path = require("node:path");

function manifestPathFor(storeRoot) {
  return path.join(storeRoot, "manifest.json");
}

function readStoreManifest(storeRoot) {
  const manifestPath = manifestPathFor(storeRoot);
  if (!fs.existsSync(manifestPath)) {
    return { status: "missing", manifestPath, manifest: null };
  }
  try {
    return { status: "read", manifestPath, manifest: JSON.parse(fs.readFileSync(manifestPath, "utf8")) };
  } catch (error) {
    return { status: "unreadable", manifestPath, manifest: null, error };
  }
}

/**
 * status: "current"  the store was generated for the expected build
 *         "stale"    it was generated for another build
 *         "unknown"  no manifest, an unreadable one, or one without a build
 * A store with no manifest is a source checkout running from its tracked data
 * or an install that has not built its database yet; neither is "stale".
 */
// expectedBuild is the client build the release serves; expectedSdeBuild the public SDE build its
// generated tables come from (server/src/gameStore/releaseBuilds.js). The manifest's build is the SDE build.
// Callers that pass only expectedBuild expect the two to be equal.
function describeStaticDataBuild({ storeRoot, expectedBuild, expectedSdeBuild = expectedBuild }, read = readStoreManifest(storeRoot)) {
  const result = { status: "unknown", storeBuild: null, expectedBuild, expectedSdeBuild, manifestPath: read.manifestPath, message: "" };
  if (read.status !== "read") {
    result.message = read.status === "missing"
      ? `No manifest at ${read.manifestPath}; the store's build is unknown.`
      : `The manifest at ${read.manifestPath} cannot be read: ${read.error && read.error.message}.`;
    return result;
  }
  const storeBuild = Number(read.manifest && read.manifest.build);
  if (!Number.isInteger(storeBuild) || storeBuild <= 0) {
    result.message = `The manifest at ${read.manifestPath} names no build.`;
    return result;
  }
  result.storeBuild = storeBuild;
  if (storeBuild === expectedSdeBuild) {
    result.status = "current";
    result.message = expectedSdeBuild === expectedBuild
      ? `The store's generated tables are for client build ${storeBuild}.`
      : `The store's generated tables are for SDE build ${storeBuild} and client build ${expectedBuild}.`;
    return result;
  }
  result.status = "stale";
  result.message =
    `The store's generated tables (types, dogma, stations and so on) are for build ${storeBuild}, ` +
    `but this release serves ${expectedSdeBuild === expectedBuild ? `build ${expectedBuild}` : `SDE build ${expectedSdeBuild} (client ${expectedBuild})`}. Stop the server and run ` +
    "tools\\DatabaseCreator\\CreateDatabase.bat or node tools/Maintenance/refresh-static-data.js to replace them. " +
    "Characters, items, corporations and other player data are not touched.";
  return result;
}


const rebuildInstructions = "Stop EveJS and run CreateDatabase.bat /force. For Docker, run " +
  "docker compose run --rm --no-deps maintenance refresh-static-data --force.";

function inspectInstalledStaticData({ storeRoot, dataDir, expectedBuild, expectedSdeBuild = expectedBuild }) {
  const { EXTRACTION_PROFILE, SETUP_SCHEMA_VERSION, GENERATED } = require("../../../tools/DatabaseCreator/setup-inputs");
  const { isRuntimeTable } = require("./tableOwnership");
  const read = readStoreManifest(storeRoot);
  const state = describeStaticDataBuild({ storeRoot, expectedBuild, expectedSdeBuild }, read);
  if (state.status !== "current") return state;

  const extraction = read.manifest.clientStaticExtraction;
  const generated = read.manifest.generatedTables;
  const seeds = read.manifest.staticTables;
  if (extraction?.profile !== EXTRACTION_PROFILE || extraction.schemaVersion !== SETUP_SCHEMA_VERSION ||
      extraction.build !== expectedBuild ||
      !/^[a-f0-9]{64}$/.test(extraction.recordsSha256 ?? "") ||
      !Array.isArray(generated) || !Array.isArray(seeds) ||
      !["certificates", "itemTypes", "npcOwnerDirectory", "stations", "typeDogma", "wreckGraphicProfiles", ...GENERATED].every((table) => generated.includes(table))) {
    return { ...state, status: "stale", message: "The store needs tables generated from matching client records." };
  }

  const missing = [...new Set([...generated, ...seeds])].filter((table) => {
    if (typeof table !== "string" || !/^[A-Za-z0-9_]+$/.test(table)) return true;
    if (isRuntimeTable(table)) return false;
    const stat = fs.statSync(path.join(dataDir, table, "data.json"), { throwIfNoEntry: false });
    return !stat?.isFile() || stat.size === 0;
  });
  return missing.length
    ? { ...state, status: "stale", message: `Missing generated static tables: ${missing.join(", ")}.` }
    : state;
}

function validateInstalledStaticData(options) {
  const state = inspectInstalledStaticData(options);
  if (state.status !== "current") throw new Error(`${state.message} ${rebuildInstructions}`);
  return state;
}

module.exports = {
  describeStaticDataBuild, inspectInstalledStaticData, validateInstalledStaticData, rebuildInstructions,
  manifestPathFor, readStoreManifest,
};
