"use strict";
/**
 * The territory contour, on its own.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelBlob.test.js
 *
 * `app/blob.js` is the one piece of the Territory map that is neither DOM nor
 * canvas: it takes a set of points and returns the rings around them. That
 * makes it the one piece that can be tested for what it actually claims, and
 * the claims are geometric rather than cosmetic.
 *
 * The tuning it encodes is a statement about this SDE. Stars sit on a near-
 * regular lattice about 56 grid units apart, and the whole design of the view
 * rests on two consequences of that: two systems joined by a gate read as one
 * region, and two systems that are two jumps apart do not. If that stopped
 * being true, every claim on the map would be one blob and the shape -- which
 * is the only reason the view exists -- would be gone.
 */

const test = require("node:test");
const assert = require("node:assert");

// The lattice spacing this SDE measures, and the constant every case below is
// written in terms of rather than in raw grid units.
const GATE = 56;

let blob = null;
async function load() {
  if (!blob) blob = await import("./app/blob.js");
  return blob;
}

// A ring's area by the shoelace formula. Used only to tell a real region from
// a sliver -- no case asserts an exact area, because the area is a consequence
// of the kernel width and would be a test of the tuning rather than of the code.
function area(ring) {
  let total = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    total += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(total) / 2;
}

const closed = (ring) =>
  ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];

test("an empty claim draws nothing rather than throwing", async () => {
  const { blobRings } = await load();
  assert.deepStrictEqual(blobRings([]), []);
  assert.deepStrictEqual(blobRings(null), []);
});

test("one system is one bubble, and it is closed", async () => {
  const { blobRings } = await load();
  const rings = blobRings([[0, 0]]);
  assert.strictEqual(rings.length, 1);
  assert.ok(closed(rings[0]), "an unclosed ring cannot be filled");
  // Smaller than the lattice cell it sits in: a lone member must not reach far
  // enough to touch a neighbour it has no gate to.
  assert.ok(area(rings[0]) < GATE * GATE, "a lone system claims more than its own cell");
});

test("two systems a gate apart merge into one region", async () => {
  // The case the whole view depends on. A claim is a connected set of systems
  // and it has to read as one shape, not as a scatter of dots.
  const { blobRings } = await load();
  const rings = blobRings([[0, 0], [GATE, 0]]);
  assert.strictEqual(rings.length, 1, "neighbouring systems did not merge");
  assert.ok(rings.every(closed));
});

test("two systems two jumps apart stay two regions", async () => {
  // The other half of the same claim, and the one that keeps the picture
  // honest: the runtime's set is the set of systems, so a member with no
  // member beside it is a bubble and not a bridge to the next one.
  const { blobRings } = await load();
  const rings = blobRings([[0, 0], [GATE * 2, 0]]);
  assert.strictEqual(rings.length, 2, "systems with a gap between them were joined");
});

test("a chain of systems is one region however long it runs", async () => {
  const { blobRings } = await load();
  const chain = [0, 1, 2, 3, 4, 5, 6].map((step) => [step * GATE, 0]);
  const rings = blobRings(chain);
  assert.strictEqual(rings.length, 1);
  // The detached-lobe case: a claim that reaches out through a pipe is still
  // one region, which is what makes the reach visible rather than inferable.
  assert.ok(area(rings[0]) > area(blobRings([[0, 0]])[0]) * 4);
});

test("a claim that surrounds a system it cannot reach comes back with a hole", async () => {
  // A ring of members around an empty middle is not a solid claim, and drawing
  // it as one would say a corporation may work a system it may not. The hole
  // is a second ring, which the painter fills with the even-odd rule.
  const { blobRings } = await load();
  const ring = [];
  for (let i = 0; i < 12; i += 1) {
    const angle = (i / 12) * Math.PI * 2;
    ring.push([Math.cos(angle) * GATE * 2, Math.sin(angle) * GATE * 2]);
  }
  const rings = blobRings(ring);
  assert.strictEqual(rings.length, 2, "the unreachable middle was filled in");
  assert.ok(rings.every(closed));
  const areas = rings.map(area).sort((a, b) => b - a);
  assert.ok(areas[0] > areas[1], "the hole is smaller than the region around it");
});

test("a four-jump ball is one region and costs a frame, not a stall", async () => {
  // The realistic case: `policy.radius` is 4, so this is the shape of an actual
  // base's operating area on a regular lattice. It is computed once per
  // selection rather than per frame, but once per selection still has to be
  // fast enough that changing the picker does not visibly hitch.
  const { blobRings } = await load();
  const ball = [];
  for (let x = -4; x <= 4; x += 1) {
    for (let y = -4; y <= 4; y += 1) {
      if (Math.abs(x) + Math.abs(y) <= 4) ball.push([x * GATE, y * GATE]);
    }
  }
  const started = Date.now();
  const rings = blobRings(ball);
  const elapsed = Date.now() - started;
  assert.strictEqual(rings.length, 1);
  assert.ok(elapsed < 250, `a four-jump ball took ${elapsed}ms`);
});

test("a neck joins two lobes into one region", async () => {
  // The faction view's whole reason for existing: an empire whose claim comes
  // in detached pieces reads as a dozen unrelated empires unless the pieces are
  // joined. The join is a set of narrow-kernel points along a route, handed to
  // the same field as the members.
  const { blobRings, neckPoints } = await load();
  const left = [[0, 0], [GATE, 0]];
  const right = [[GATE * 8, 0], [GATE * 9, 0]];
  assert.strictEqual(blobRings(left.concat(right)).length, 2, "the two lobes already touched");

  const joined = blobRings(left.concat(right, neckPoints([[GATE, 0], [GATE * 8, 0]])));
  assert.strictEqual(joined.length, 1, "the neck did not join the lobes");
  assert.ok(closed(joined[0]));
});

test("a neck is visibly thinner than the claim it joins", async () => {
  // The honesty constraint. A neck as wide as a lobe would claim the space
  // it crosses, and the systems under it are systems nobody may work.
  const { blobRings, neckPoints } = await load();
  const ring = blobRings([[0, 0], [GATE * 6, 0]]
    .concat(neckPoints([[0, 0], [GATE * 6, 0]])))[0];
  const height = (from, to) => {
    let span = 0;
    for (const [x, y] of ring) if (x > from && x < to) span = Math.max(span, Math.abs(y) * 2);
    return span;
  };
  const lobe = height(-GATE / 2, GATE / 2);
  const neck = height(GATE * 2, GATE * 4);
  assert.ok(neck > 0, "the neck pinched out entirely");
  assert.ok(neck < lobe * 0.8, `the neck is as fat as the claim: ${neck} vs ${lobe}`);
});

test("a neck point carries its own kernel and leaves the members alone", async () => {
  // Per-point widths are what makes the neck possible, and the members have to
  // keep the lattice-tuned width or every claim on the map changes shape.
  const { blobRings, neckPoints, BLOB_LINK_SIGMA, BLOB_SIGMA } = await load();
  assert.ok(BLOB_LINK_SIGMA < BLOB_SIGMA);
  for (const point of neckPoints([[0, 0], [GATE, 0]])) {
    assert.strictEqual(point[2], BLOB_LINK_SIGMA);
  }
  // Two members two jumps apart still do not merge with the neck kernel
  // absent, which is the rule the rest of the file is written against.
  assert.strictEqual(blobRings([[0, 0], [GATE * 2, 0]]).length, 2);
});

test("a blob is the same shape wherever it sits on the grid", async () => {
  // The Territory map draws a faction's border at half again the default width,
  // so the widest kernel in a set is no longer the default one. The buckets a
  // field sample sums over are sized from the widest kernel present -- and when
  // they were sized from the default instead, the outer half of a wider kernel
  // fell outside the buckets that were searched. The contour came out a hair
  // small, and by a *different* hair depending on where the points sat against
  // the bucket boundaries.
  //
  // Measured rather than argued: about one part in ten thousand of the area,
  // far too small to see on the map and trivial to assert here. Translation
  // invariance is the right thing to assert, because it is a property of what a
  // contour is rather than of any number this file is tuned to.
  const { blobRings, BLOB_SIGMA } = await load();
  const sigma = BLOB_SIGMA * 1.6;
  const areaAt = (shift) => {
    const points = [];
    for (let x = 0; x < 7; x += 1) {
      for (let y = 0; y < 7; y += 1) points.push([shift + x * GATE, shift + y * GATE, sigma]);
    }
    const rings = blobRings(points);
    assert.strictEqual(rings.length, 1, `a solid block came back as ${rings.length} regions`);
    return area(rings[0]);
  };
  const still = areaAt(0);
  for (const shift of [17, 61, 118, 179, 236]) {
    const moved = areaAt(shift);
    assert.ok(Math.abs(moved - still) / still < 1e-6,
      `the same blob measured ${moved} at offset ${shift} and ${still} at none`);
  }
});

test("the merge distance is the distance the contour actually merges at", async () => {
  // Exported so the Territory map can group a claim into the lobes it will look
  // like. A constant that disagreed with the field would group claims into
  // lobes that are not the ones on screen, and necks would join the wrong
  // pairs or be drawn where the contour had already joined them.
  const { blobRings, BLOB_MERGE_DISTANCE } = await load();
  assert.strictEqual(blobRings([[0, 0], [BLOB_MERGE_DISTANCE - 2, 0]]).length, 1);
  assert.strictEqual(blobRings([[0, 0], [BLOB_MERGE_DISTANCE + 2, 0]]).length, 2);
});

test("every ring closes, so a fill can never bleed across the map", async () => {
  // An open ring is not a cosmetic problem: canvas closes the path for you and
  // fills the chord, which paints a claim over systems nobody claims.
  const { blobRings } = await load();
  const scattered = [];
  for (let i = 0; i < 60; i += 1) {
    scattered.push([(i * 37) % 400, (i * 91) % 300]);
  }
  const rings = blobRings(scattered);
  assert.ok(rings.length > 0);
  for (const ring of rings) {
    assert.ok(closed(ring), "a ring came back open");
    assert.ok(ring.length > 3, "a ring came back too short to have an area");
  }
});
