"use strict";

/**
 * Which SDE the panel's build scripts read, answered once.
 *
 * `build_names.js` and `build_map.js` both parse CCP's static data export, and
 * they have to parse the *same* one: a map built from one build and names built
 * from another would label the wrong stars, which is worse than no map. Both go
 * through here so the answer cannot differ between them.
 *
 * The discovery rule is a deliberate second copy of `server/src/utils/sdeDirectory.js`:
 * newest `eve-online-static-data-<build>-jsonl` directory under `_local/sde`.
 * The panel is required under bare `node` by `bridge_service.test.js` and must
 * not reach into `server/src`, so it cannot share the module — but the rule is
 * the same, and `server/tests/sdeDirectory.test.js` asserts the two agree on
 * this tree. (An earlier version of this comment claimed the rule matched
 * `wreckRadius.js`. It did not: that file scanned `<repo>/data`, a root this
 * tree does not have, and silently resolved to nothing.)
 *
 * Neither script is run by the server, so nothing here is on a hot path —
 * clarity beats streaming, and the three files the map needs total 8.5 MB
 * against `mapMoons.jsonl`'s 214 MB.
 */

const fs = require("node:fs");
const path = require("node:path");

const TREE_ROOT = path.join(__dirname, "..", "..");
const SDE_ROOT = path.join(TREE_ROOT, "_local", "sde");

/**
 * Newest SDE directory, or null when `_local/sde` is absent.
 *
 * Absent is the normal state of a fresh clone: the SDE is generated and
 * gitignored. Every caller reports that rather than raising, because a missing
 * SDE costs a regenerable cache and not the panel.
 */
function resolveSdeDirectory(root = SDE_ROOT) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() &&
        /^eve-online-static-data-\d+-jsonl$/i.test(entry.name))
      .map((entry) => path.join(root, entry.name))
      .sort((left, right) => right.localeCompare(left))[0] || null;
  } catch (error) {
    return null;
  }
}

/**
 * The build number out of a directory name, or 0 when it does not carry one.
 *
 * Recorded in whatever the caller generates, so a stale cache can be told from
 * a current one without reparsing 8.5 MB to find out.
 */
function sdeBuildNumber(directory) {
  const match = /eve-online-static-data-(\d+)-jsonl$/i.exec(directory || "");
  return match ? Number(match[1]) : 0;
}

/**
 * Call `visit` with every parsed record in one JSONL file.
 *
 * A malformed line is skipped rather than thrown, the same tradeoff
 * `build_names.js` has always made: one bad record costs one star, where a
 * raise costs the whole cache. Returns how many records were visited, so a
 * caller can tell "file missing" from "file empty".
 */
function eachJsonlRecord(directory, fileName, visit) {
  if (!directory) return 0;
  const filePath = path.join(directory, fileName);
  if (!fs.existsSync(filePath)) return 0;

  let visited = 0;
  for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      continue;
    }
    visit(record);
    visited += 1;
  }
  return visited;
}

module.exports = {
  SDE_ROOT,
  TREE_ROOT,
  eachJsonlRecord,
  resolveSdeDirectory,
  sdeBuildNumber,
};
