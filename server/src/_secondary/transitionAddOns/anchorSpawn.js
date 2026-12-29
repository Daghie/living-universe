"use strict";

// Living Universe: stock transitions hands in its own offset-spawn helper.
const path = require("path");
const { toFiniteNumber } = require("../../common/numbers");
const worldData = require(path.join(__dirname, "../../space/worldData"));

function createSolarSystemAnchorSpawnState({ buildOffsetSpawnState }) {
  /**
   * The same spawn state, aimed at one named anchor in the system rather than at
   * whatever `buildSolarSystemSpawnState` reaches first.
   *
   * `/solar` alone always lands on `stargates[0]`. That is the right answer for
   * "put me in that system" and the wrong one for "put me where that fleet is
   * working": an asteroid belt is routinely hundreds of thousands of kilometres
   * from the first gate, so the two are indistinguishable from a fixed starting
   * point. Any static scene entity is accepted, because a duty anchor is a belt
   * today and the generated ice and moon sites are celestials.
   *
   * Returns null when the anchor is not in that system, so a caller can fall back
   * to the system spawn rather than teleporting somebody to a guess.
   */
  return function buildSolarSystemAnchorSpawnState(solarSystemID, anchorID) {
    const numericAnchorID = toFiniteNumber(anchorID, 0);
    if (numericAnchorID <= 0) {
      return null;
    }

    const system = worldData.getSolarSystemByID(solarSystemID);
    if (!system) {
      return null;
    }

    const anchor = worldData
      .getStaticSceneForSystem(solarSystemID)
      .find((entry) => (
        entry &&
        toFiniteNumber(entry.itemID || entry.stationID, 0) === numericAnchorID
      ));
    if (!anchor || !anchor.position) {
      return null;
    }

    const radius = Math.max(toFiniteNumber(anchor.radius, 0), 0);
    return {
      anchorType: anchor.kind || (anchor.stationID ? "station" : "anchor"),
      anchorID: numericAnchorID,
      anchorName:
        anchor.itemName || anchor.stationName || `Anchor ${numericAnchorID}`,
      ...buildOffsetSpawnState(anchor, {
        minOffset: Math.max(radius * 0.4, 5000),
        clearance: 5000,
      }),
    };
  };
}

module.exports = { createSolarSystemAnchorSpawnState };
