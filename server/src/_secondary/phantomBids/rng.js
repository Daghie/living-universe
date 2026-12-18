"use strict";

// Seeded randomness for phantom bids. A stream is a pure function of (world salt, parts...), so
// a cycle can be rebuilt exactly after a crash or a ceiling pause and a test can replay it.
// Players cannot predict a stream without the salt, which is never shown to anyone.

const crypto = require("crypto");

// sfc32: a small, fast, well-distributed generator with 128 bits of state.
function sfc32(a, b, c, d) {
  return function next() {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    const t = (((a + b) >>> 0) + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = ((c << 21) | (c >>> 11)) >>> 0;
    c = (c + t) >>> 0;
    return t / 4294967296;
  };
}

function seedFrom(salt, parts) {
  const digest = crypto.createHash("sha256").update([String(salt), ...parts.map(String)].join("\u0000")).digest();
  return [digest.readUInt32LE(0), digest.readUInt32LE(4), digest.readUInt32LE(8), digest.readUInt32LE(12)];
}

function createRng(salt, ...parts) {
  const raw = sfc32(...seedFrom(salt, parts));
  // Warm up: sfc32 seeds from a hash are fine, but the first outputs are cheap to discard.
  for (let i = 0; i < 8; i += 1) raw();
  let spare = null;
  const rng = {
    nextFloat: raw,
    // Inclusive integer in [lo, hi].
    int(lo, hi) {
      return lo + Math.floor(raw() * (hi - lo + 1));
    },
    chance(probability) {
      return raw() < probability;
    },
    // Standard normal (Box-Muller, one value cached).
    normal() {
      if (spare !== null) {
        const value = spare;
        spare = null;
        return value;
      }
      let u = 0;
      while (u === 0) u = raw();
      const v = raw();
      const radius = Math.sqrt(-2 * Math.log(u));
      spare = radius * Math.sin(2 * Math.PI * v);
      return radius * Math.cos(2 * Math.PI * v);
    },
    // Fisher-Yates on a copy.
    shuffle(list) {
      const out = list.slice();
      for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(raw() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
  };
  return rng;
}

module.exports = { createRng };
