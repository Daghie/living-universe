"use strict";

// Where the EVE static data export lives, answered once for the whole server.
//
// CCP ships the SDE as a build-numbered directory —
// `eve-online-static-data-<build>-jsonl` — and this tree carries exactly one of
// them, generated and gitignored, under `_local/sde/`. It is not committed, so a
// fresh clone has none: absent is a normal state and every caller here reports
// it rather than raising.
//
// This module exists because there were four separate answers to "where is the
// SDE", written independently, and two of them were wrong in the same way: they
// named `<repo>/data`, a directory that does not exist in this tree, and one of
// the two also hardcoded build 3294658 where the tree carries 3396210. Both
// failed by returning an empty result that was then cached, so the symptom was
// never an error — it was `regionName: null` on every row the redshift monitor
// served (2026-09-01-the-redshift-monitor-names-no-region-or-constellation).
//
// The rule: scan each root for build-numbered directories, keep the ones that
// actually contain the file the caller needs, and take the highest build number.
// `data/` is still searched first because an install laid down by the packaging
// overlay may put the export there; `_local/sde/` is where a dev tree has it.
//
// `tools/lu-monitor/sde.js` implements the same rule separately and must keep
// doing so: the panel is required under bare `node` by
// `tools/lu-monitor/bridge_service.test.js` and cannot reach into `server/src`
// for a resolver. That copy is deliberate and says so.

const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "../../..");

// Ordered: first root that yields a match wins, and within a root the highest
// build number wins.
const DEFAULT_ROOTS = Object.freeze([
  path.join(REPO_ROOT, "data"),
  path.join(REPO_ROOT, "_local", "sde"),
]);

const BUILD_DIRECTORY_PATTERN = /^eve-online-static-data-(\d+)-jsonl$/i;

function listBuildDirectories(fileSystem, root) {
  let entries;
  try {
    entries = fileSystem.readdirSync(root, { withFileTypes: true });
  } catch (_error) {
    // Missing or unreadable root. Normal on a fresh clone.
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!entry || !entry.isDirectory()) continue;
    const match = BUILD_DIRECTORY_PATTERN.exec(entry.name);
    if (!match) continue;
    found.push({
      build: Number(match[1]),
      fullPath: path.join(root, entry.name),
    });
  }
  // Numeric, not lexicographic: build 10000000 sorts below 999999 as a string.
  return found.sort((left, right) => right.build - left.build);
}

/**
 * The newest SDE directory that contains every file in `requiredFiles`.
 *
 * Returns `null` when nothing matches, which is the fresh-clone case. Pass
 * `requiredFiles` so a partial export — one the generator was interrupted
 * halfway through — is skipped rather than selected and then read as empty.
 */
function resolveSdeDirectory(options = {}) {
  const roots = Array.isArray(options.roots) && options.roots.length > 0
    ? options.roots
    : DEFAULT_ROOTS;
  const requiredFiles = Array.isArray(options.requiredFiles)
    ? options.requiredFiles
    : [];
  const fileSystem = options.fileSystem || fs;

  for (const root of roots) {
    for (const candidate of listBuildDirectories(fileSystem, root)) {
      const complete = requiredFiles.every((file) =>
        fileSystem.existsSync(path.join(candidate.fullPath, file)));
      if (complete) return candidate.fullPath;
    }
  }
  return null;
}

/**
 * The build number out of a directory path, or 0 when it carries none.
 *
 * Worth logging beside anything generated from the export, so a stale cache can
 * be told from a current one without reparsing the source to find out.
 */
function sdeBuildNumber(directory) {
  const match = BUILD_DIRECTORY_PATTERN.exec(path.basename(directory || ""));
  return match ? Number(match[1]) : 0;
}

/**
 * The roots that were searched, for a log line that says where we looked.
 *
 * A missing SDE is worth exactly one message, and the message is only useful if
 * it names the paths — the failures this module replaced named a path that had
 * never existed and nobody noticed for weeks.
 */
function describeSearchedRoots(roots = DEFAULT_ROOTS) {
  return roots.join(", ");
}

module.exports = {
  DEFAULT_ROOTS,
  describeSearchedRoots,
  resolveSdeDirectory,
  sdeBuildNumber,
};
