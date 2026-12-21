"use strict";

// PL-04: a flight whose tick keeps failing (missing route, a tick that throws every time) used to be
// retried every 10 s forever - silently for ROUTE_NOT_FOUND, one WARN per attempt (6/min/flight) for a
// throw. Bounded rule: the first MAX_FAST_RETRIES failures retry at the old 10 s pace; the failure that
// reaches the limit logs ONE line ("parked") and the flight then retries only every PARKED_RETRY_MS, with
// no further lines. Nothing is dropped: a flight whose cause clears (route reloaded, bad data fixed)
// still recovers on its next slow retry, and a success resets the count. Memory only (no save change).
const FAST_RETRY_MS = 10_000;
const MAX_FAST_RETRIES = 6;
const PARKED_RETRY_MS = 10 * 60_000;
const MAX_TRACKED = 20_000;

function createFlightRetryGuard(options = {}) {
  const log = options.log || { warn() {} };
  const fastMs = options.fastRetryMs ?? FAST_RETRY_MS;
  const maxFast = options.maxFastRetries ?? MAX_FAST_RETRIES;
  const parkedMs = options.parkedRetryMs ?? PARKED_RETRY_MS;
  const failures = new Map(); // flightID -> consecutive failures

  // Returns the delay until the next attempt; logs once when the flight is parked.
  function failure(flightID, reason) {
    const key = String(flightID);
    const count = (failures.get(key) || 0) + 1;
    failures.delete(key);
    failures.set(key, count);
    if (failures.size > MAX_TRACKED) failures.delete(failures.keys().next().value);
    if (count === maxFast) {
      log.warn(
        `[LivingUniverse] Flight ${flightID} failed ${count} times in a row (${reason}); ` +
        `parked: slow retry (on-grid flights keep ticking each second), no further log lines.`,
      );
    }
    return count >= maxFast ? parkedMs : fastMs;
  }

  function success(flightID) {
    failures.delete(String(flightID));
  }

  function isParked(flightID) {
    return (failures.get(String(flightID)) || 0) >= maxFast;
  }

  return { failure, success, isParked, size: () => failures.size };
}

module.exports = { createFlightRetryGuard, FAST_RETRY_MS, MAX_FAST_RETRIES, PARKED_RETRY_MS };
