"use strict";

// One-time trigger for the ops 15-16 release (owner order 18 Dec 2026). A request file in the data root
// ('lu-release-ops-15-16.request') asks the corp ops to release the stuck ops 98000001-15 and -16 once: the ops
// layer (releaseStuckOps) enforces the allowlist, so a file naming any other op is refused there. No file = nothing
// happens and nothing is logged. When the release ended well the file is renamed '.done'; a held release keeps it,
// so the next boot tries again (the release is idempotent: a finished op is simply 'absent').

const fs = require("fs");
const path = require("path");

const REQUEST_NAME = "lu-release-ops-15-16.request";

function parseIds(text) {
  return [...new Set(String(text || "").split(/[\s,;]+/).filter((token) => /^\d+-\d+$/.test(token)))];
}

function runReleaseRequest({ ops, dataRoot, log, fsApi = fs }) {
  const file = path.join(dataRoot, REQUEST_NAME);
  let text;
  try {
    if (!fsApi.existsSync(file)) {
      if (log) log.info(`[PlayerCorpOps] release request: none at ${file}`);
      return { ran: false };
    }
    text = fsApi.readFileSync(file, "utf8");
  } catch (error) {
    if (log) log.warn(`[PlayerCorpOps] release request ${file} unreadable: ${error.message}`);
    return { ran: false, error: error.message };
  }
  if (!ops || typeof ops.releaseStuckOps !== "function") return { ran: false };
  const ids = parseIds(text);
  if (log) log.info(`[PlayerCorpOps] release request found (${file}): ${ids.length ? ids.join(", ") : "the two allowlisted ops"}`);
  const answer = ops.releaseStuckOps(ids, {
    onSettled: (result) => {
      if (!result.ok) {
        if (log) log.warn(`[PlayerCorpOps] release request kept (${file}): not every op finished; it runs again on the next boot`);
        return;
      }
      try {
        fsApi.renameSync(file, `${file}.done`);
        if (log) log.info(`[PlayerCorpOps] release request done: ${file} renamed .done`);
      } catch (error) {
        if (log) log.warn(`[PlayerCorpOps] release request ${file} could not be renamed .done: ${error.message}`);
      }
    },
  });
  return { ran: true, answer };
}

module.exports = { REQUEST_NAME, parseIds, runReleaseRequest };
