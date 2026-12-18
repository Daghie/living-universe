"use strict";

// Discovery and defaults for the flight-family descriptors, with nothing behind them.
//
// Split out of ./index.js so a reader that only wants the *data* on a descriptor
// does not have to pay for the registry's validation, which requires two spawn
// catalogs, which transitively require gameStore. That cost is right for the
// server — validating a band against the real spawn groups is the whole point —
// and wrong for two other callers:
//
//   * `tools/lu-monitor/bots.js` maps a flight's family to what it is doing.
//     It is a separate read-only process holding a persisted row, and requiring
//     gameStore from it is refused outright under `node --test`.
//   * any test that wants one row per registered family without booting a world.
//
// So: this file requires nothing but `fs` and `path`, and the descriptor files
// under ./families/ require nothing at all. Keep both true. A descriptor that
// needs to compute something at load time is a descriptor that has stopped being
// data, and the first symptom will be the panel's test suite refusing to start.
//
// ./index.js discovers through here, so there is exactly one discovery rule and
// exactly one set of defaults. What index.js adds on top is validation and the
// two load-bearing orderings.

const fs = require("fs");
const path = require("path");

const FAMILIES_DIR = path.join(__dirname, "families");

// Applied to every descriptor so an optional field is absent rather than
// undefined at every read site. These live here rather than in index.js because
// a caller reading descriptors directly must see the same defaults the runtime
// does -- `aggressiveSpawn` reading undefined instead of false in one process
// and not the other is exactly the drift this split exists to prevent.
const DEFAULTS = Object.freeze({
  regionalGroupKey: () => null,
  hostileTo: Object.freeze([]),
  roams: false,
  aggressiveSpawn: false,
  usesPirateFaction: false,
});

/**
 * Every descriptor file under ./families/, in filename order, defaults applied.
 *
 * Filename order rather than emitOrder: this is discovery, and a broken
 * descriptor should always fail in the same place. The two orderings that matter
 * (planOrder, emitOrder) are declared on the descriptors and applied by
 * ./index.js, which is the thing that knows why they matter.
 *
 * Not cached. It is six `require` calls against a warm module cache, both
 * callers hold their own result, and a cache here would be one more thing for a
 * test to reset.
 */
function loadDescriptors() {
  const files = fs.readdirSync(FAMILIES_DIR)
    .filter((name) => name.endsWith(".js"))
    .sort();
  return files.map((name) => {
    const descriptor = require(path.join(FAMILIES_DIR, name));
    if (!descriptor || typeof descriptor !== "object") {
      throw new Error(
        `Flight family descriptor "families/${name}" does not export an object.`,
      );
    }
    if (typeof descriptor.key !== "string" || descriptor.key === "") {
      throw new Error(
        `Flight family descriptor "families/${name}" has no "key". ` +
        "families/ holds one descriptor per file and nothing else.",
      );
    }
    return Object.freeze({ ...DEFAULTS, ...descriptor });
  });
}

module.exports = {
  DEFAULTS,
  FAMILIES_DIR,
  loadDescriptors,
};
