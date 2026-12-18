"use strict";

const fs = require("node:fs");
const path = require("node:path");
const requiredFiles = require("./sde-files.json");

function readSdeMetadata(directory) {
  return JSON.parse(fs.readFileSync(path.join(directory, "_sde.jsonl"), "utf8"));
}

function validateSdeDirectory(directory, build) {
  if (!directory || !fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`SDE JSONL directory not found: ${directory || "(missing)"}`);
  }
  for (const name of requiredFiles) {
    const stat = fs.statSync(path.join(directory, name), { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size === 0) throw new Error(`Extracted SDE is missing ${name}.`);
  }
  const meta = readSdeMetadata(directory);
  if (meta._key !== "sde" || meta.buildNumber !== build) {
    throw new Error(`Expected CCP SDE build ${build}, found ${meta.buildNumber ?? "unknown"}.`);
  }
}

// CCP does not publish an SDE for every client build. A release for such a build downloads the
// newest archive CCP has (archiveBuild) and stamps the extracted folder with its own build, so every
// table generated from it carries the release build. The archive's own build stays in the
// metadata as archiveBuildNumber. The line is written the same way everywhere, so its hash is stable.
function stampSdeDirectory(directory, archiveBuild, build) {
  if (!Number.isSafeInteger(archiveBuild) || !Number.isSafeInteger(build) || archiveBuild <= 0 || archiveBuild > build) {
    throw new Error(`Cannot stamp SDE archive build ${archiveBuild} as build ${build}.`);
  }
  const meta = readSdeMetadata(directory);
  if (meta._key !== "sde") throw new Error("SDE metadata record is missing.");
  const archiveOf = Number.isSafeInteger(meta.archiveBuildNumber) ? meta.archiveBuildNumber : meta.buildNumber;
  if (archiveOf !== archiveBuild) {
    throw new Error(`Expected CCP SDE archive build ${archiveBuild}, found ${archiveOf ?? "unknown"}.`);
  }
  if (meta.buildNumber === build) return false;
  const releaseDate = typeof meta.releaseDate === "string" ? `"releaseDate": ${JSON.stringify(meta.releaseDate)}, ` : "";
  const line = `{"_key": "sde", "buildNumber": ${build}, ${releaseDate}"archiveBuildNumber": ${archiveBuild}}\n`;
  fs.writeFileSync(path.join(directory, "_sde.jsonl"), line, "utf8");
  return true;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === "--stamp") {
      const [, directory, archiveBuild, build] = args;
      stampSdeDirectory(directory, Number(archiveBuild), Number(build));
      validateSdeDirectory(directory, Number(build));
    } else {
      const [directory, build] = args;
      validateSdeDirectory(directory, Number(build));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { validateSdeDirectory, stampSdeDirectory };
