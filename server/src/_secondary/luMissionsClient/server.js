"use strict";

// LU missions in the client's Opportunities board and mission tracker (b27). The client has no
// static data for LU mission content IDs; a small client module (client/missions.py), sent at
// login through clientDelivery, shows the server's title and briefing for them instead of raising.
// Sent whenever LU missions can be offered: with the missions framework or the sample agents on.
// docs/CLIENT-UI-DELIVERY.md

const path = require("node:path");
const engine = require(path.join(__dirname, "../../modApi"));
const config = require(path.join(__dirname, "../../config"));
const log = require(path.join(__dirname, "../../utils/logger"));
const { getDefaultClientLoginDelivery } = require(path.join(__dirname, "..", "clientDelivery", "clientLoginDelivery"));
const { VERSION, registerLuMissionsClient } = require("./service");

function isEnabled() {
  return config.luMissionsFrameworkEnabled === true || config.luMissionSampleEnabled === true;
}

function exec(runtimeContext) {
  registerLuMissionsClient({
    BaseService: engine.baseService,
    delivery: getDefaultClientLoginDelivery({ log }),
    serviceManager: runtimeContext.serviceManager,
  });
  log.info(`[LuMissionsClient] v${VERSION} sent at login: LU missions show their own titles in Opportunities`);
}

module.exports = {
  get enabled() {
    return isEnabled();
  },
  serviceName: "luMissionsClient",
  exec,
  _testing: { isEnabled },
};
