"use strict";

const path = require("path");

const {
  resolveStationPhysicalRadius,
} = require(path.join(__dirname, "../stationRadius"));
const {
  DEFAULT_EMPIRE_SENTRY_DISTANCE_METERS,
  getEmpireSentryLayout,
} = require("./empireSentryLayout");

const JITA_4_4_STATION_ID = 60003760;
const JITA_4_4_SENTRY_TYPES = Object.freeze([3741, 3741, 3739, 3740, 3741, 3739, 3741, 3741]);

function getStationSentryDistanceMeters(station = null) {
  return Math.max(
    DEFAULT_EMPIRE_SENTRY_DISTANCE_METERS,
    resolveStationPhysicalRadius(station, {
      fallbackRadius: DEFAULT_EMPIRE_SENTRY_DISTANCE_METERS,
    }),
  );
}

function getStationSentryLayout(system, station = null) {
  return getEmpireSentryLayout(system, {
    distanceMeters: getStationSentryDistanceMeters(station),
    orderedTypeIDs: Number(station?.stationID) === JITA_4_4_STATION_ID
      ? JITA_4_4_SENTRY_TYPES
      : undefined,
  });
}

module.exports = {
  getStationSentryDistanceMeters,
  getStationSentryLayout,
};
