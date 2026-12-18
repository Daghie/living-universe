"use strict";
const assert = require("node:assert/strict");
const WAIT = 45 * 60_000;
function drive(s, pilot, phase, nowMs) {
  let now = nowMs;
  for (let step = 0; step < 2000; step++) {
    if (phase ? pilot.fetch?.phase === phase : !pilot.fetch) return now;
    const deadline = Number(pilot.fetch?.mover?.nextTransitionAtMs) || now;
    now = Math.max(now + 1000, deadline);
    s.fetch.wave(s.state, now, { force: true });
  }
  assert.fail(`fetch did not reach ${phase || "home"}: ${JSON.stringify(pilot.fetch)}`);
}
module.exports = { WAIT, drive };
