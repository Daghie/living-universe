"use strict";

// LU Command's region spread: the offline push that gives each region of the 2D
// schematic clear space and room for its tile, and the table the client reads.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { spreadRegions, overlaps, tilePixels } = require(path.join(__dirname, "..", "..", "tools", "lu-command",
  "build-region-spread.js"));

const TABLE = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "regionSpread.py");

function square(id, name, x, y, size) {
  return { id, name, points: [[x, y], [x + size, y], [x, y + size], [x + size, y + size]] };
}

test("regions piled on one another end up with no two boxes overlapping", () => {
  const regions = [];
  for (let i = 0; i < 24; i += 1) regions.push(square(i, `Region ${i}`, (i % 4) * 0.5, Math.floor(i / 4) * 0.5, 2));
  const spread = spreadRegions(regions, 0.3);
  assert.deepEqual(overlaps(spread), []);
  for (const entry of spread) {
    // Each box holds its systems and the margin on every side.
    assert.ok(entry.w >= 2 + 0.6 - 1e-9 && entry.h >= 2 + 0.6 - 1e-9);
  }
});

test("regions already clear of each other stay where they are", () => {
  const regions = [square(1, "A", 0, 0, 1), square(2, "B", 40, 0, 1), square(3, "C", 0, 40, 1)];
  for (const entry of spreadRegions(regions, 0.2)) {
    assert.ok(Math.hypot(entry.dx, entry.dy) < 1e-9, `region ${entry.id} moved`);
  }
});

test("a longer name asks for a wider tile", () => {
  assert.ok(tilePixels("The Kalevala Expanse").width > tilePixels("Fade").width);
  assert.equal(tilePixels("A").width, tilePixels("Fade").width);
});

test("the committed table names every k-space region once, in ASCII", () => {
  const text = fs.readFileSync(TABLE, "utf8");
  assert.ok(/^[\x00-\x7f]*$/.test(text), "the client module must stay ASCII");
  const ids = [...text.matchAll(/^ {4}(\d+): \((-?\d+\.\d+), (-?\d+\.\d+)\),/gm)].map((match) => Number(match[1]));
  assert.equal(ids.length, 70);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((id) => id >= 10000000 && id < 11000000));
  assert.match(text, /^ZOOM_LATTICE_LY = \d+\.\d+/m);
});
