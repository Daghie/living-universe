"use strict";

// PL-04: a flight tick that fails every time is retried fast a bounded number of times, then parked
// with ONE log line and a slow retry; a success resets it.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const guardPath = path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingFlightRetryGuard");
const { createFlightRetryGuard, FAST_RETRY_MS, MAX_FAST_RETRIES, PARKED_RETRY_MS } = require(guardPath);

test("fast retries are bounded, parking logs exactly one line, then retries slow and silent", () => {
  const lines = [];
  const guard = createFlightRetryGuard({ log: { warn: (m) => lines.push(m) } });
  const delays = [];
  for (let i = 0; i < 40; i += 1) delays.push(guard.failure(9, "ROUTE_NOT_FOUND"));
  assert.deepEqual(delays.slice(0, MAX_FAST_RETRIES - 1), Array(MAX_FAST_RETRIES - 1).fill(FAST_RETRY_MS));
  assert.ok(delays.slice(MAX_FAST_RETRIES - 1).every((d) => d === PARKED_RETRY_MS));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /Flight 9 failed 6 times in a row \(ROUTE_NOT_FOUND\); parked: slow retry \(on-grid flights keep ticking each second\), no further log lines/);
  assert.equal(guard.isParked(9), true);
});

test("a success resets the count so a recovered flight is not parked later by old failures", () => {
  const guard = createFlightRetryGuard({ log: { warn() {} } });
  for (let i = 0; i < MAX_FAST_RETRIES - 1; i += 1) guard.failure(1, "x");
  guard.success(1);
  assert.equal(guard.failure(1, "x"), FAST_RETRY_MS);
  assert.equal(guard.isParked(1), false);
  assert.equal(guard.size(), 1);
});

test("the runtime tick routes both failure paths through the guard (wiring pin)", () => {
  const src = fs.readFileSync(path.join(path.dirname(guardPath), "livingUniverseRuntime.js"), "utf8");
  assert.match(src, /flight\.lastError = "ROUTE_NOT_FOUND";\s*\n\s*flight\.nextTransitionAtMs = nowMs \+ flightRetryGuard\.failure\(/);
  assert.match(src, /const retryMs = flightRetryGuard\.failure\(flight\.flightID, `tick failed/);
  // the tick path must schedule the guard's delay (not a constant) and gate the per-attempt WARN
  assert.match(src, /const retryMs = flightRetryGuard\.failure\(flight\.flightID, `tick failed: \$\{error\.message\}`\);\s*\n\s*flight\.nextTransitionAtMs = nowMs \+ retryMs;/);
  assert.match(src, /if \(retryMs < PARKED_RETRY_MS\) \{\s*\n\s*log\.warn\(`\[LivingUniverse\] Flight \$\{flight\.flightID\} tick failed/);
  assert.match(src, /if \(!tickFailed\) flightRetryGuard\.success\(flight\.flightID\)/);
});
