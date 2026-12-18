"use strict";

// #260 owner decisions as data. The P-numbered rules date from 2 Oct 2026; the
// tuning the owner accepted on 4 Oct 2026 is marked "owner 4 Oct". Values
// marked "tunable" were chosen by the implementation and are listed in
// docs/FACTION-ADVANCED-PRODUCTION.md#planetary-operators.
const DEFAULTS = Object.freeze({
  // Owner 4 Oct: two operators per faction, from courier (travel-block)
  // slots. The operators keep flying their courier routes; planet work runs
  // in the background.
  operatorsPerFaction: 2,
  minOperatorsPerFaction: 2,
  maxOperatorsPerFaction: 3,
  // Owner 4 Oct: five planets per operator.
  planetsPerOperator: 5,
  // P4: two lanes of 6,000 units/hour per planet. A unit is one P0-equivalent:
  // a lane making Nanites (2,400 P0 each) yields 2.5 Nanites/hour.
  lanesPerPlanet: 2,
  laneUnitsPerHour: 6000,
  // Owner 4 Oct: recipe needs plus a +50 % burst buffer.
  burstFraction: 0.5,
  // Owner 4 Oct: reserves are sized for ten recipe runs (reserves.js).
  reserveRuns: 10,
  // Owner 4 Oct: hard storage per lane, in m3, whatever the reserve target says.
  laneStorageM3: 1000,
  // P7: an accrual gap longer than this is reported as offline credit.
  offlineThresholdMs: 5 * 60_000,
  // Integer safety and a sane bound on one credit: 30 days.
  maxAccrualWindowMs: 30 * 24 * 3_600_000,
  // Bounded work: lanes visited per pass, and (owner 4 Oct) a 10-minute
  // accrual cadence per lane.
  maxLanesPerPass: 16,
  laneAccrualIntervalMs: 10 * 60_000,
  // Owner 4 Oct: 2 new pickup offers per pass, 24 open pickups at most.
  maxActivePickups: 24,
  maxPickupOffersPerPass: 2,
  // Owner 4 Oct: planets up to two jumps outside territory may be used.
  nearbyJumps: 2,
  // Owner 4 Oct: goods above the hub's reserve target are also hauled to the
  // hub, up to a second, larger cap. Tunable: the surplus cap is this many
  // times the reserve target (3 x 10 runs x 1.5 = 45 recipe runs).
  hubSurplusCapFactor: 3,
  // Owner 4 Oct: a planet whose pickup station is the destination still needs
  // a short timed trip to the planet and back. Tunable: the round trip time.
  hubPlanetTripMs: 6 * 60_000,
  // Owner 4 Oct: pirates also use planets along their lowsec corridors.
  // Tunable bound: at most this many corridor systems per pirate faction,
  // nearest to the pirate home first.
  maxCorridorSystems: 48,
});

function resolveConfig(overrides = {}) {
  const config = { ...DEFAULTS, ...Object.fromEntries(Object.entries(overrides || {}).filter(([, value]) => value !== undefined)) };
  config.operatorsPerFaction = Math.max(config.minOperatorsPerFaction,
    Math.min(config.maxOperatorsPerFaction, Math.trunc(Number(config.operatorsPerFaction) || 0)));
  for (const key of ["planetsPerOperator", "lanesPerPlanet", "laneUnitsPerHour", "maxLanesPerPass", "maxActivePickups",
    "maxPickupOffersPerPass", "reserveRuns", "hubPlanetTripMs", "maxCorridorSystems"]) {
    const value = Math.trunc(Number(config[key]));
    if (!Number.isSafeInteger(value) || value < 0) throw Error(`PI_CONFIG_INVALID:${key}`);
    config[key] = value;
  }
  // The surplus cap is a second, LARGER cap: never below the reserve itself.
  const factor = Number(config.hubSurplusCapFactor);
  if (!Number.isFinite(factor) || factor < 1) throw Error("PI_CONFIG_INVALID:hubSurplusCapFactor");
  return Object.freeze(config);
}

module.exports = { DEFAULTS, resolveConfig };
