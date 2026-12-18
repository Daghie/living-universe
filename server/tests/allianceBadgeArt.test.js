"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const art = require("../src/services/corporation/allianceBadgeArt");

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Walk the chunk list the way a decoder would, so a malformed length or CRC
// shows up here rather than as a broken image in the client.
function readChunks(png) {
  assert.ok(png.subarray(0, 8).equals(PNG_SIGNATURE), "missing PNG signature");
  const chunks = [];
  let offset = 8;
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString("ascii");
    chunks.push({ type, data: png.subarray(offset + 8, offset + 8 + length) });
    offset += 12 + length;
  }
  assert.equal(offset, png.length, "chunk lengths do not cover the file exactly");
  return chunks;
}

function decode(png) {
  const chunks = readChunks(png);
  assert.deepEqual(
    chunks.map((entry) => entry.type),
    ["IHDR", "IDAT", "IEND"],
  );
  const header = chunks[0].data;
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  assert.deepEqual(
    [header[8], header[9], header[10], header[11], header[12]],
    [8, 6, 0, 0, 0],
    "expected 8-bit RGBA, deflate, no interlace",
  );
  const raw = zlib.inflateSync(chunks[1].data);
  assert.equal(raw.length, height * (width * 4 + 1));
  return { width, height, raw };
}

function pixels(png) {
  const { width, height, raw } = decode(png);
  const opaque = new Map();
  let transparent = 0;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    assert.equal(raw[rowStart], 0, "expected filter type 0 on every scanline");
    for (let x = 0; x < width; x += 1) {
      const offset = rowStart + 1 + x * 4;
      if (raw[offset + 3] < 200) {
        transparent += 1;
        continue;
      }
      const key = `${raw[offset]},${raw[offset + 1]},${raw[offset + 2]}`;
      opaque.set(key, (opaque.get(key) || 0) + 1);
    }
  }
  return { width, height, opaque, transparent };
}

test("a badge is a structurally valid RGBA PNG a decoder can walk", () => {
  const { width, height } = decode(art.renderAllianceBadge(99000001));
  assert.equal(width, art.RENDER_SIZE);
  assert.equal(height, art.RENDER_SIZE);
});

test("a badge paints all three palette layers and leaves its corners clear", () => {
  const { opaque, transparent } = pixels(art.renderAllianceBadge(99000001));
  const layers = [...opaque.values()].filter((count) => count > 500);
  assert.equal(layers.length, 3, "expected field, band and accent to each cover area");
  assert.ok(transparent > 15000, `only ${transparent} transparent pixels outside the disc`);
});

test("the same alliance always renders the identical bytes", () => {
  assert.ok(
    art.renderAllianceBadge(99000001).equals(art.renderAllianceBadge(99000001)),
  );
});

test("hue buckets keep any two palettes a visible distance apart", () => {
  const hues = new Set();
  for (let seed = 0; seed < 64; seed += 1) {
    hues.add(art.paletteForSeed(seed)[1].join(","));
  }
  assert.equal(hues.size, 12, "expected exactly the twelve hue buckets");
});

test("different alliances do not render the same badge", () => {
  const rendered = new Set();
  for (const allianceID of [99000001, 99000002, 99000003, 99000004, 99000005]) {
    rendered.add(art.renderAllianceBadge(allianceID).toString("base64"));
  }
  assert.equal(rendered.size, 5);
});
