"use strict";
/**
 * The lowsec ore bands the Territory map's overlay paints.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/resourceContext.test.js
 *
 * What is worth asserting here is what the panel could get wrong on its own. The band rule itself
 * belongs to `server/src/services/mining/lowsecResourcePolicy.js` and is tested there; restating
 * "a corridor system is a corridor system" against a hand-built fixture would only prove that this
 * file can copy an answer. So these cases check the seam: that the real policy is the one that
 * ran, that all four bands are disjoint, and that each band carries the approved
 * moon tiers and finite deposit limits.
 */

const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const resourceContext = require("./resourceContext.js");
const starMap = require("./map.js");
const policy = require(path.join(__dirname, "..", "..", "server", "src", "services",
  "mining", "lowsecResourcePolicy.js"));

// Four stars: highsec, two lowsec and nullsec, on a chain. Nothing here is admitted by a corridor
// -- the corridor policy names real regions and this region ID is not one of them -- which is the
// point of the fixture: it is the *shape* of the answer that is being checked.
const FIXTURE = {
  sdeBuild: 3396210,
  systems: [
    [30000001, 10, 10, 0.9, 10000002, 20000001, 0],
    [30000002, 20, 10, 0.4, 10000002, 20000001, 0],
    [30000003, 30, 10, 0.2, 10000002, 20000001, 0],
    [30000004, 40, 10, -0.5, 10000002, 20000001, 0],
  ],
  edges: [[0, 1], [1, 2], [2, 3]],
  regions: [], counts: {},
};

test("eligible stars appear in exactly one ore band, including highsec and nullsec", () => {
  const context = resourceContext.buildResourceContext(FIXTURE);
  assert.strictEqual(context.available, true, context.message || "");
  const { corridor, lowsec, highsec, nullsec } = context.systemIDs;
  const overlap = corridor.filter((systemID) => lowsec.includes(systemID));
  assert.deepStrictEqual(overlap, [], "a system was put in both bands");
  // Highsec and nullsec have their own moon tiers, outside both lowsec sets.
  for (const systemID of [30000001, 30000004]) {
    assert.ok(!corridor.includes(systemID) && !lowsec.includes(systemID),
      `${systemID} is not lowsec and was banded anyway`);
  }
  assert.deepStrictEqual(highsec, [30000001]);
  assert.deepStrictEqual(nullsec, [30000004]);
  assert.equal(new Set([...highsec, ...lowsec, ...corridor, ...nullsec]).size, 4);
  assert.deepStrictEqual(lowsec, [30000002, 30000003], "the two lowsec stars were not both banded");
});

test("a missing star map is an unavailable envelope, not an empty overlay", () => {
  // The distinction the Author tab already draws, for the same reason: a blank overlay and a
  // cluster with genuinely no rich lowsec look identical, and one of them is a cache nobody built.
  const context = resourceContext.buildResourceContext(null);
  assert.strictEqual(context.available, false);
  assert.match(context.message, /build_map\.js/);
  assert.deepStrictEqual(context.systemIDs, { highsec: [], corridor: [], lowsec: [], nullsec: [] });
});

test("moon tiers follow approved geology while only corridors gain advanced ordinary ore", () => {
  // The two facts the grading means. If ordinary lowsec ever came back carrying either, the
  // overlay's bright ring would be marking a distinction that had stopped existing.
  const rich = resourceContext.describeBand(policy.BANDS.CORRIDOR);
  const plain = resourceContext.describeBand(policy.BANDS.LOWSEC);
  assert.deepStrictEqual(plain.moonTiers, ["R64"]);
  assert.deepStrictEqual(resourceContext.describeBand("highsec").moonTiers, ["R4", "R8"]);
  assert.deepStrictEqual(resourceContext.describeBand("nullsec").moonTiers, ["R16", "R32"]);
  assert.equal(plain.moonDeposit.capM3, 4000);
  // Owner ore numbers 28 Nov (moon ore x3): server/src/_secondary/moonBeltPolicy.js PRESENCE 0.1 -> 0.3 (e163cc75b).
  assert.equal(rich.moonDeposit.beltChance, 0.3);
  assert.equal(rich.moonDeposit.renewalHours, 24);
  assert.deepStrictEqual(plain.highEnd, [], "ordinary lowsec was given advanced families");
  assert.deepStrictEqual(rich.moonTiers, ["R64"]);
  assert.ok(rich.highEnd.length > 0, "the corridor band carries no high-end family at all");
  // Read off the policy rather than listed here: a family promoted into `advanced` has to reach
  // the tooltip without a second edit, which is the reason the tier table is consulted at all.
  assert.deepStrictEqual(rich.highEnd,
    Object.keys(policy.FAMILIES)
      .filter((name) => resourceContext.HIGH_END_TIERS.includes(policy.FAMILIES[name].tier))
      .filter((name) => rich.families.includes(name))
      .sort((a, b) => a.localeCompare(b)));
});

test("the real cluster bands a minority of its lowsec rich, or the overlay says nothing", t => {
  // Against map.json when it is there, skipped when it is not, exactly as the rest of this suite
  // treats the caches. The assertion is deliberately a proportion rather than a count: the count
  // is the corridor policy's to change, and pinning it here would fail every time somebody tuned
  // a jump budget. What must hold is that the bright ring stays a minority mark -- an overlay
  // that painted most of lowsec rich would have stopped drawing a distinction.
  const mapPayload = starMap.loadMap();
  if (!mapPayload) {
    t.skip("map.json is not built; run node tools/lu-monitor/build_map.js");
    return;
  }
  const { corridor, lowsec } = resourceContext.bandSystems(mapPayload);
  assert.ok(corridor.length > 0, "no lowsec system is rich, so the overlay would draw nothing");
  assert.ok(corridor.length < lowsec.length,
    `${corridor.length} rich against ${lowsec.length} ordinary: the mark is not a minority`);
});
