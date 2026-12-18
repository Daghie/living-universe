"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const worldData = require("../src/space/worldData");
const securityBands = require("../src/space/securityBands");
const beltRatRuntime = require("../src/space/npc/beltRatRuntime");
const dungeonSiteSpawnPolicy = require("../src/services/dungeon/dungeonSiteSpawnPolicy");
const dungeonUniverseRuntime = require("../src/services/dungeon/dungeonUniverseRuntime");

// #87: the high/low/null-sec split is also written out in beltRatRuntime, dungeonUniverseRuntime and
// dungeonSiteSpawnPolicy (the engagement policy already routes through securityBands). Those are STOCK files
// and stay untouched (a pure refactor is not worth the port cost); securityBands.bandForFiniteSecurity is
// the one LU helper, and this table proves it answers identically to each of them on the edges (0 is lowsec
// for the dungeon and belt-rat code, nullsec for the engagement policy; an unknown system is lowsec in two
// and nullsec in the third, which the helper never sees).

// The old code, copied verbatim, is the reference.
const legacy = {
  engagement(value) {            // securityBands.classifySecurityStatus
    const v = Number(value);
    if (value === null || value === undefined || !Number.isFinite(v)) return null;
    if (v >= 0.45) return "highsec";
    return v > 0 ? "lowsec" : "nullsec";
  },
  dungeonUniverse(record) {      // dungeonUniverseRuntime.getSecurityBand (after the wormhole range)
    const s = (() => { const n = Number(record && (record.securityStatus ?? record.security)); return Number.isFinite(n) ? n : 0; })();
    if (s >= 0.45) return "highsec";
    if (s >= 0) return "lowsec";
    return "nullsec";
  },
  dungeonSite(record) {          // dungeonSiteSpawnPolicy.getSecurityBand
    const s = Number(record && (record.securityStatus ?? record.security));
    if (Number.isFinite(s)) {
      if (s >= 0.45) return "highsec";
      if (s >= 0) return "lowsec";
    }
    return "nullsec";
  },
  beltRat(record) {              // beltRatRuntime.resolveSecurityProfile's band
    const n = Number(record && (record.securityStatus ?? record.security));
    const s = Number.isFinite(n) ? n : 0;
    const table = [[0.8, "highsec"], [0.45, "highsec"], [0.1, "lowsec"], [0, "lowsec"], [-0.45, "nullsec"], [-Infinity, "nullsec"]];
    return (table.find(([min]) => s >= min) || table[table.length - 1])[1];
  },
};

const VALUES = [
  1, 0.95, 0.9, 0.8, 0.7999999, 0.5, 0.45, 0.4500001, 0.4499999, 0.449, 0.4, 0.2, 0.1, 0.0999, 0.05, 0.0499, 0.0001,
  0, -0, -0.0001, -0.1, -0.25, -0.449, -0.45, -0.4500001, -0.99, -1, -Infinity, Infinity, NaN,
  "0.45", "0", "-0", "", " ", "abc", true, false, [], {}, 0.45 - Number.EPSILON, 0.45 + Number.EPSILON,
];
// A record that carries its security under either key, or none, and a system world data does not know.
const RECORDS = [
  ...VALUES.map(v => ({ label: `securityStatus ${String(v)}`, record: { solarSystemID: 30000001, securityStatus: v } })),
  ...VALUES.map(v => ({ label: `security ${String(v)}`, record: { solarSystemID: 30000001, security: v } })),
  { label: "no security key", record: { solarSystemID: 30000001 } },
  { label: "null securityStatus falls to security", record: { solarSystemID: 30000001, securityStatus: null, security: 0.45 } },
  { label: "unknown system", record: null },
];

function withSystem(t, record, fn) {
  t.mock.method(worldData, "getSolarSystemByID", () => record);
  return fn();
}

test("#87 the shared helper keeps the engagement policy's split exactly (0 is nullsec, non-numbers are unknown)", () => {
  for (const value of VALUES) {
    assert.equal(securityBands.classifySecurityStatus(value), legacy.engagement(value), `value ${String(value)}`);
  }
  assert.equal(securityBands.classifySecurityStatus(0), "nullsec");
  assert.equal(securityBands.classifySecurityStatus(-0), "nullsec");
  assert.equal(securityBands.classifySecurityStatus(0.45), "highsec");
});

test("#87 the zero-is-lowsec split the dungeon and belt-rat code use is one helper with the same edges", () => {
  const helper = securityBands.bandForFiniteSecurity;
  assert.equal(typeof helper, "function");
  for (const value of VALUES.filter(v => Number.isFinite(Number(v)))) {
    const n = Number(value);
    const expected = n >= 0.45 ? "highsec" : n >= 0 ? "lowsec" : "nullsec";
    assert.equal(helper(n, { zeroIsLowsec: true }), expected, `value ${String(value)}`);
    assert.equal(helper(n), legacy.engagement(n), `default split, value ${String(value)}`);
  }
  assert.equal(helper(0.45, { zeroIsLowsec: true }), "highsec");
  assert.equal(helper(0, { zeroIsLowsec: true }), "lowsec");
  assert.equal(helper(-0, { zeroIsLowsec: true }), "lowsec");
  assert.equal(helper(-0.0001, { zeroIsLowsec: true }), "nullsec");
});

test("#87 dungeonUniverseRuntime, dungeonSiteSpawnPolicy and beltRatRuntime (untouched) match the shared helper and their reference", t => {
  for (const { label, record } of RECORDS) {
    withSystem(t, record, () => {
      assert.equal(dungeonUniverseRuntime._testing.getSecurityBand(30000001), legacy.dungeonUniverse(record), `dungeonUniverse: ${label}`);
      assert.equal(dungeonSiteSpawnPolicy._testing.getSecurityBand(30000001), legacy.dungeonSite(record), `dungeonSite: ${label}`);
      assert.equal(beltRatRuntime.resolveSecurityProfile(30000001).band, legacy.beltRat(record), `beltRat: ${label}`);
      // The shared helper gives the same answer wherever the record carries a usable number.
      const n = Number(record && (record.securityStatus ?? record.security));
      if (Number.isFinite(n)) {
        const shared = securityBands.bandForFiniteSecurity(n, { zeroIsLowsec: true });
        assert.equal(shared, dungeonUniverseRuntime._testing.getSecurityBand(30000001), `helper vs dungeonUniverse: ${label}`);
        assert.equal(shared, dungeonSiteSpawnPolicy._testing.getSecurityBand(30000001), `helper vs dungeonSite: ${label}`);
        assert.equal(shared, beltRatRuntime.resolveSecurityProfile(30000001).band, `helper vs beltRat: ${label}`);
      }
    });
  }
});

test("#87 wormhole space is wormhole in all three, whatever world data says", t => {
  withSystem(t, { solarSystemID: 31000005, securityStatus: 0.9 }, () => {
    assert.equal(dungeonUniverseRuntime._testing.getSecurityBand(31000005), "wormhole");
    assert.equal(dungeonSiteSpawnPolicy._testing.getSecurityBand(31000005), "wormhole");
    assert.equal(beltRatRuntime.resolveSecurityProfile(31000005).band, "wormhole");
  });
});

test("#87 beltRat profile edges (untouched code, pinned)", t => {
  const profile = (security) => withSystem(t, { solarSystemID: 30000001, securityStatus: security },
    () => beltRatRuntime.resolveSecurityProfile(30000001));
  assert.equal(profile(0.8).minSecurity, 0.8);
  assert.equal(profile(0.79).minSecurity, 0.45);
  assert.equal(profile(0.45).minSecurity, 0.45);
  assert.equal(profile(0.449).minSecurity, 0.1);
  assert.equal(profile(0.1).minSecurity, 0.1);
  assert.equal(profile(0.099).minSecurity, 0);
  assert.equal(profile(0).minSecurity, 0);
  assert.equal(profile(-0).minSecurity, 0);
  assert.equal(profile(-0.0001).minSecurity, -0.45);
  assert.equal(profile(-0.45).minSecurity, -0.45);
  assert.equal(profile(-0.451).minSecurity, Number.NEGATIVE_INFINITY);
  assert.equal(profile(0.3).eligible, true);
});
