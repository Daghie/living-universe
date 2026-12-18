"use strict";

// TEST ONLY (b26): start and end a pretend Incursion for the LU Incursion-avoidance world run,
// without the stock Incursion lifecycle (a real tale needs a frozen profile, site slots and an
// isolated store). It swaps the shared livingIncursionAvoid service for one fed by this helper's
// own tale list and hands it to the shared danger map, exactly as server.js wires the real one,
// so every LU traffic check sees the pretend Incursion's systems. Nothing is saved.
//
// Refuses outside node --test, so no install can start an Incursion through it.
//
//   const incursion = startTestIncursion({ systems: [30002187, 30002188], constellationID: 20000320 });
//   ... run the world ...
//   incursion.end();      // the systems clear, as an expiry would
//   incursion.restore();  // the previous service back (t.after)

const avoid = require("../../src/_secondary/livingIncursionAvoid");
const dangerMap = require("../../src/_secondary/livingDangerMap");

let nextTaleID = 8_900_000_000_000;

function startTestIncursion({ systems, constellationID = 0, stagingSystemID = 0, log = () => {} } = {}) {
  if (!process.env.NODE_TEST_CONTEXT && process.env.EVEJS_TEST_WORLD !== "1") {
    throw new Error("startTestIncursion is test-only (node --test / EVEJS_TEST_WORLD=1)");
  }
  const ids = (Array.isArray(systems) ? systems : []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
  if (!ids.length) throw new Error("startTestIncursion needs at least one system");
  const previous = avoid.shared();
  const tales = new Map();
  const service = avoid.createIncursionAvoid({ enabled: () => true, listTales: () => [...tales.values()], log });
  const taleID = (nextTaleID += 2);
  tales.set(taleID, { taleID, terminal: null, placement: { constellationID, stagingSolarSystemID: stagingSystemID || ids[0],
    systems: ids.map((solarSystemID) => ({ solarSystemID })) } });
  avoid.setShared(service);
  dangerMap.shared().setBlockedSource(service);
  service.rebuild();
  return {
    taleID,
    service,
    end() {
      tales.set(taleID, { ...tales.get(taleID), terminal: { outcome: "expired" } });
      service.rebuild();
    },
    restore() {
      avoid.setShared(previous);
      dangerMap.shared().setBlockedSource(previous);
    },
  };
}

module.exports = { startTestIncursion };
