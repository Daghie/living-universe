"use strict";

// The generated SDE placement supplies the system, dungeon, spawn point and
// hull. The positions below are scoped to the systems where they were authored
// or captured. Adani's ship position is from Mission 49.lsw (messages.rowid 85650).
const COMMANDERS = {
  3019365: { solarSystemID: 30005217,
    position: { x: 620_000_000_000, y: 33_000_000_000, z: -150_000_000_000 } },
  3019366: { solarSystemID: 30005215,
    position: { x: 720_000_000_000, y: 45_000_000_000, z: -180_000_000_000 } },
  3019367: { solarSystemID: 30005201,
    position: { x: 520_000_000_000, y: 57_000_000_000, z: -220_000_000_000 } },
  3019368: { solarSystemID: 30005218,
    position: { x: -1618040217600, y: 141710008320, z: -2055420026880 },
    agentObjectID: 942417, agentNameID: 190297,
    evidence: { coordinate: "messages.rowid", row: 85650,
      sha256: "c904e4439cec20d90d814f37157e8929f9be7ece55aa6d1ef9e1854b5dbad238" } },
};

function applyCommanderHomebases(agentsByID, placementsByID = {}) {
  for (const [key, homebase] of Object.entries(COMMANDERS)) {
    const native = agentsByID[key];
    const placement = placementsByID[key];
    if (!native || Number(placement?.solarSystemID) !== homebase.solarSystemID || !placement.typeID) continue;
    agentsByID[key] = {
      ...native,
      stationID: null,
      stationTypeID: null,
      sourceStationID: native.stationID,
      sourceSolarSystemID: native.solarSystemID,
      solarSystemID: placement.solarSystemID,
      isInSpace: true,
      agentInSpace: {
        ...placement, ...homebase, position: { ...homebase.position },
        source: homebase.evidence ? "blood-stained-stars:captured-commander" : "blood-stained-stars:authored-commander",
      },
    };
  }
}

function commanderIDForSystem(solarSystemID) {
  return Number(Object.keys(COMMANDERS).find(key => COMMANDERS[key].solarSystemID === Number(solarSystemID))) || null;
}

function isCommander(agentID) {
  return Object.hasOwn(COMMANDERS, agentID);
}

module.exports = { applyCommanderHomebases, commanderIDForSystem, isCommander };
