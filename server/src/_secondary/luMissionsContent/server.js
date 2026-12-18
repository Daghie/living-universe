"use strict";

// Mission builder v1 (#565): registers every LU mission and generated mission site at boot, ALWAYS.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md section 12 B.
//
// This service has no switch on purpose. The secondary loader never runs a disabled service, and the
// stock startup reconcile purges a pilot's offered or accepted mission (and its site) when neither its
// content ID nor its site template resolves. So switching LU missions off (luMissions/server.js) stops
// new LU offers but must never delete LU missions pilots already hold: this service keeps them
// resolvable. Cost: one registration call and a few small catalog reads at boot; nothing runs later.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));
const log = require(path.join(__dirname, "../../utils/logger"));
const content = require(path.join(__dirname, "../luMissions/content"));
const templateRegistry = require(path.join(__dirname, "../luMissions/templateRegistry"));

function exec() {
  const result = content.registerContent({
    missionAuthority: engine.missionAuthority,
    templateRegistry,
    log,
  });
  log.info(`[LuMissions] content registered kinds=${result.kinds.join(",") || "none"} missions=${result.accepted.length}` +
    (result.missing.length ? ` noCatalog=${result.missing.join(",")}` : "") +
    (result.faults.length ? ` FAULTS=${result.faults.join(",")}` : "") +
    (result.fallback && result.fallback.length ? ` PLACEHOLDERS=${result.fallback.join(",")}` : "") +
    (result.refused.length ? ` refused=${result.refused.join(",")}` : ""));
  return result;
}

module.exports = {
  enabled: true,
  serviceName: "luMissionsContent",
  exec,
};
