"use strict";

const path = require("path");
const fs = require("node:fs");

// The client SDE JSONL export lives outside the repository, so its location
// comes from the command line or the environment. There is no built-in
// default: a path that exists on one developer's machine only hid the setting
// from everyone else.
const CLIENT_SDE_ROOT_ENV = "EVEJS_SDE_JSONL_ROOT";

// Returns the resolved root, or null when neither the flag nor the
// environment names one. Callers that need the root report the absence with
// missingClientSdeRootMessage when they first use it, so parsing alone (for
// --help, or a test deciding whether to skip) never throws.
function resolveClientSdeRoot(cliValue, env = process.env) {
  const value = cliValue || env[CLIENT_SDE_ROOT_ENV];
  return value ? path.resolve(value) : null;
}

function missingClientSdeRootMessage(flag = "--client-sde-root") {
  return (
    `No client SDE root given. Set ${CLIENT_SDE_ROOT_ENV} to the ` +
    `build-stamped client-records folder, or pass ${flag} <path>.`
  );
}

// The selected export is authority for its build, even when a compiler module
// was loaded earlier under a different default. Explicit declarations must agree.
function resolveClientBuild(sourceRoot, { manifestBuild, clientBuild, fallbackBuild, env = process.env } = {}) {
  const recordFile = path.join(sourceRoot, "records.json");
  let recordBuild;
  if (fs.existsSync(recordFile)) {
    const index = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    if (index.version !== 1) throw new Error("Unsupported client records index version");
    recordBuild = index.build;
  }
  const declarations = [["records.json", recordBuild], ["target manifest", manifestBuild],
    ["requested build", clientBuild], ["EVEJS_DUNGEON_CLIENT_BUILD", env.EVEJS_DUNGEON_CLIENT_BUILD]]
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([source, value]) => {
      const build = Number(value);
      if (!Number.isSafeInteger(build) || build <= 0) throw new Error(`Invalid client build in ${source}`);
      return { source, build };
    });
  const selected = declarations[0] || { source: "reviewed legacy default", build: Number(fallbackBuild) };
  if (!Number.isSafeInteger(selected.build) || selected.build <= 0) throw new Error("A client records index or explicit reviewed build is required");
  for (const declared of declarations) {
    if (declared.build !== selected.build) throw new Error(`Client build mismatch: ${selected.source} is ${selected.build}, ${declared.source} is ${declared.build}`);
  }
  return selected.build;
}

module.exports = {
  CLIENT_SDE_ROOT_ENV,
  missingClientSdeRootMessage,
  resolveClientSdeRoot,
  resolveClientBuild,
};
