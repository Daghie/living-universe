"use strict";

const path = require("path");

const config = require(path.join(__dirname, "../../config"));

function toFloat(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function clampCostIndex(value) {
  const numeric = toFloat(value, 0);
  if (!(numeric > 0)) {
    return 0;
  }
  return numeric > 1 ? 1 : numeric;
}

/**
 * Static approximation of EVE's industry system cost index.
 *
 * Live EVE tracks a separate cost index per solar system and per activity,
 * derived server-side from the industry work done in each system. That
 * formula is not in the client, so this server does not derive one: a single
 * configurable index (industrySystemCostIndex) stands in for every system and
 * activity. The server does count installed jobs per system over the last
 * 24 hours (industryRuntimeState.listIndustryJobsOverLast24Hours, which feeds
 * map.GetIndustryJobsOverLast24Hours), but nothing turns those counts into an
 * index.
 *
 * The (solarSystemID, activityID) signature is intentional: it is the seam a
 * dynamic index can fill in without touching the quote, facility or map call
 * sites. For now both arguments are ignored.
 */
function resolveSystemCostIndex(solarSystemID, activityID) {
  return clampCostIndex(config.industrySystemCostIndex);
}

module.exports = {
  clampCostIndex,
  resolveSystemCostIndex,
};
