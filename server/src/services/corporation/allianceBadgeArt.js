"use strict";

// Alliance badges, drawn rather than sourced.
//
// Alliance records carry no logo fields at all -- a badge is purely a PNG on
// disk -- and nothing ever seeded one, so every alliance served
// images/alliance-default.png. The two Living Universe blocs are deliberately
// factionless (allianceHome.js keeps them isNPC:false so the alliance API
// accepts them and so they read as player blocs), which rules out handing them
// an empire crest: that would claim an identity the design explicitly denies
// them. So these are generated instead -- geometric, deterministic from the
// alliance ID, and distinct from every faction crest in the tree.
//
// storeAllianceLogo writes one payload to all six sizes, so a single render at
// RENDER_SIZE covers the whole set.

const zlib = require("zlib");

const RENDER_SIZE = 256;
const SUPERSAMPLE = 3;

// A fixed list of palettes collided: alliance IDs 99000001 and 99000003 landed
// on the same one and the badges were near-indistinguishable. The hue is
// derived continuously instead, with saturation and lightness pinned to bands
// that stay legible at 32px and never approach an empire crest's colours.
function hslToRgb(hue, saturation, lightness) {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const sector = ((hue % 360) + 360) % 360 / 60;
  const second = chroma * (1 - Math.abs((sector % 2) - 1));
  const [red, green, blue] = sector < 1 ? [chroma, second, 0]
    : sector < 2 ? [second, chroma, 0]
      : sector < 3 ? [0, chroma, second]
        : sector < 4 ? [0, second, chroma]
          : sector < 5 ? [second, 0, chroma]
            : [chroma, 0, second];
  const offset = lightness - chroma / 2;
  return [
    Math.round((red + offset) * 255),
    Math.round((green + offset) * 255),
    Math.round((blue + offset) * 255),
  ];
}

// Hue is quantised rather than continuous: a free hue put two badges 5 degrees
// apart, which reads as the same colour. Twelve buckets guarantee that any two
// badges either share a hue exactly -- in which case the chevron geometry still
// separates them -- or sit at least 30 degrees apart.
const HUE_BUCKETS = 12;

// Outer field, band, accent.
function paletteForSeed(seed) {
  const hue = (seed % HUE_BUCKETS) * (360 / HUE_BUCKETS);
  return [
    hslToRgb(hue, 0.34, 0.22),
    hslToRgb((hue + 22) % 360, 0.42, 0.58),
    hslToRgb(hue, 0.4, 0.92),
  ];
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed), 0);
  return Buffer.concat([length, typed, crc]);
}

function encodePng(rgba, size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // truecolour with alpha
  header[10] = 0; // deflate
  header[11] = 0; // adaptive filtering
  header[12] = 0; // no interlace

  // One filter byte per scanline, filter type 0: these are small flat images
  // and the deflate pass carries them fine without per-line prediction.
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * size * 4, (y + 1) * size * 4);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function hash32(text) {
  let hash = 0x811c9dc5;
  const value = String(text);
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

// Which of the three palette entries a point belongs to, or -1 for outside the
// badge. Sampled several times per pixel by the caller to get clean edges.
function sampleLayer(u, v, geometry) {
  const radius = Math.hypot(u, v);
  if (radius > 0.94) return -1;
  if (radius > 0.84) return 2;

  if (Math.abs(u) + Math.abs(v) <= 0.24) return 2;

  const chevron = v * geometry.flip - geometry.slope * Math.abs(u);
  if (chevron > geometry.bandLow && chevron < geometry.bandHigh) return 1;

  return 0;
}

function renderAllianceBadge(allianceID, size = RENDER_SIZE) {
  const seed = hash32(`alliance-badge:${allianceID}`);
  const palette = paletteForSeed(seed);
  const geometry = {
    flip: hash32(`flip:${allianceID}`) % 2 === 0 ? 1 : -1,
    slope: 0.55 + ((hash32(`slope:${allianceID}`) % 5) * 0.11),
    bandLow: -0.34 + ((hash32(`band:${allianceID}`) % 4) * 0.07),
  };
  geometry.bandHigh = geometry.bandLow + 0.3;

  const rgba = Buffer.alloc(size * size * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let covered = 0;

      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const u = ((x + (sx + 0.5) / SUPERSAMPLE) / size) * 2 - 1;
          const v = ((y + (sy + 0.5) / SUPERSAMPLE) / size) * 2 - 1;
          const layer = sampleLayer(u, v, geometry);
          if (layer < 0) continue;
          red += palette[layer][0];
          green += palette[layer][1];
          blue += palette[layer][2];
          covered += 1;
        }
      }

      const offset = (y * size + x) * 4;
      if (covered === 0) continue;
      rgba[offset] = Math.round(red / covered);
      rgba[offset + 1] = Math.round(green / covered);
      rgba[offset + 2] = Math.round(blue / covered);
      rgba[offset + 3] = Math.round((covered / samples) * 255);
    }
  }

  return encodePng(rgba, size);
}

module.exports = {
  RENDER_SIZE,
  paletteForSeed,
  renderAllianceBadge,
};
