"use strict";
// b22 A1 / issue #393: GET /universe must not walk getStatus() (5,000 actors on
// the game thread) more than once per cache window. The panel polls every 5 s;
// the window is 30 s by default, configurable 30-60 s, and the answer carries
// its age so the panel can print "data N s old".
const test = require("node:test");
const assert = require("node:assert/strict");
const service = require("../../server/src/_secondary/luMonitor/server");
const { collectUniverse, invalidateUniverseCache } = service.__testing;

const T0 = 1_000_000;

function makeSeams(config) {
  const seams = {
    config: config || {},
    calls: 0,
    livingUniverse: {
      getStatus(nowMs) {
        seams.calls += 1;
        return { enabled: true, populationTarget: 5000, actorCount: 5000, walkedAtMs: nowMs };
      },
    },
  };
  return seams;
}

test("reads inside the window share one getStatus() walk", () => {
  invalidateUniverseCache();
  const seams = makeSeams();
  // the panel's own 5 s poll for 30 s
  for (let s = 0; s <= 30; s += 5) collectUniverse(seams, T0 + s * 1000);
  assert.equal(seams.calls, 1, "seven panel polls over 30 s cost one walk");
});

test("a read after the window pays exactly one new walk", () => {
  invalidateUniverseCache();
  const seams = makeSeams();
  collectUniverse(seams, T0);
  collectUniverse(seams, T0 + 20_000);
  assert.equal(seams.calls, 1);
  collectUniverse(seams, T0 + 40_000);
  assert.equal(seams.calls, 2, "past the window: one rebuild");
  collectUniverse(seams, T0 + 45_000);
  assert.equal(seams.calls, 2, "and the new answer is shared again");
});

test("the answer says how old its data is", () => {
  invalidateUniverseCache();
  const seams = makeSeams();
  const first = collectUniverse(seams, T0);
  assert.equal(first.statusAgeMs, 0);
  assert.equal(first.statusCacheMs, 30_000, "default window is 30 s");
  const later = collectUniverse(seams, T0 + 12_500);
  assert.equal(later.statusAgeMs, 12_500);
  assert.equal(seams.calls, 1);
});

test("the window is configurable and clamped to 30-60 s", () => {
  for (const [seconds, expectMs] of [[45, 45_000], [5, 30_000], [600, 60_000], ["junk", 30_000]]) {
    invalidateUniverseCache();
    const seams = makeSeams({ luMonitorUniverseCacheSeconds: seconds });
    assert.equal(collectUniverse(seams, T0).statusCacheMs, expectMs, `config ${seconds}`);
  }
  invalidateUniverseCache();
  const seams = makeSeams({ luMonitorUniverseCacheSeconds: 60 });
  collectUniverse(seams, T0);
  collectUniverse(seams, T0 + 50_000);
  assert.equal(seams.calls, 1, "a 60 s window holds at 50 s");
});

test("a settings write still drops the cache at once", () => {
  invalidateUniverseCache();
  const seams = makeSeams();
  collectUniverse(seams, T0);
  invalidateUniverseCache();
  collectUniverse(seams, T0 + 1000);
  assert.equal(seams.calls, 2);
});

test("expiry is exact: still shared at window+slack-1, rebuilt at window+slack", () => {
  invalidateUniverseCache();
  const seams = makeSeams();
  collectUniverse(seams, T0);
  collectUniverse(seams, T0 + 31_499);
  assert.equal(seams.calls, 1);
  collectUniverse(seams, T0 + 31_500);
  assert.equal(seams.calls, 2);
});

test("a settings write mid-window gives the next read fresh data and age 0", () => {
  invalidateUniverseCache();
  const seams = makeSeams();
  collectUniverse(seams, T0);
  invalidateUniverseCache(); // what applyUniverseSettings / resize calls
  const after = collectUniverse(seams, T0 + 10_000);
  assert.equal(seams.calls, 2);
  assert.equal(after.statusAgeMs, 0);
});

// b22 A1b: ?verify=1 runs the drift check (a full walk), at most once per 10 min.
const { runUniverseVerify } = service.__testing;

test("verify runs the full-walk drift check once per 10 minutes and reports drift", () => {
  invalidateUniverseCache();
  let walks = 0;
  const seams = {
    config: {},
    livingUniverse: {
      getStatus: () => ({ enabled: true }),
      verifyStatus(nowMs) {
        walks += 1;
        return { drift: 0, differences: [], verifiedAtMs: nowMs, fullWalkMs: 1 };
      },
    },
  };
  const first = runUniverseVerify(seams, T0);
  assert.equal(first.ok, true);
  assert.equal(first.drift, 0);
  assert.equal(first.rateLimited, false);
  const second = runUniverseVerify(seams, T0 + 60_000);
  assert.equal(walks, 1, "a second ask inside 10 minutes does not walk");
  assert.equal(second.rateLimited, true);
  assert.equal(second.verifiedAtMs, T0, "and says when it was last verified");
  assert.ok(second.nextAllowedInMs > 0);
  runUniverseVerify(seams, T0 + 601_000);
  assert.equal(walks, 2, "after 10 minutes it walks again");
});

test("verify on a runtime without verifyStatus says so instead of throwing", () => {
  invalidateUniverseCache();
  assert.equal(runUniverseVerify({ livingUniverse: { getStatus() {} } }, T0).ok, false);
});
