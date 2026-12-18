"use strict";

// Incursion avoidance service: builds the blocked-system set at boot, rebuilds it on every
// Incursion lifecycle listener call, and hands it to the shared danger map (its blocked source).
// Memory only; nothing is saved.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));
const config = require(path.join(__dirname, "../../config"));
const log = require(path.join(__dirname, "../../utils/logger"));
const avoid = require("./index");
const dangerMap = require("../livingDangerMap");

module.exports = {
  serviceName: "livingIncursionAvoid",
  enabled: true,
  exec: function exec() {
    const lifecycle = engine.incursionLifecycle;
    const service = avoid.setShared(avoid.createIncursionAvoid({
      enabled: () => engine.subsystemGates.isEnabled("livingUniverse.incursionAvoid", config),
      listTales: () => lifecycle.listTales(),
      systemName: (systemID) => {
        const system = engine.worldData.getSolarSystemByID(systemID);
        return system && (system.solarSystemName || system.itemName) || "";
      },
      log: (line) => log.info(line),
      warn: (line) => log.warn(line),
    }));
    // WIRING POINT: the lifecycle's listeners (incursionLifecycle.subscribe) are called after every
    // create / phase / expiry / defeat / settlement; one rebuild each, a few per Incursion.
    lifecycle.subscribe(() => service.rebuild());
    service.rebuild();
    dangerMap.shared().setBlockedSource(service);
    return service;
  },
};
