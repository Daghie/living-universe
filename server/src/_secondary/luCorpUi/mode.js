"use strict";

// Which corp window players get (owner order 10, 22 Nov 2026), from one LU Monitor Sandbox switch:
//   tokeiito  only Tokeiito's LU Corp window (the shipping default; ours sends a no-op module)
//   ours      LU Corp UI v2; the one LU Corp Neocom button, LU Command's Corp button and /lucommand corp open it
// Two choices only (owner orders 51, 56, 61): one button, the switch decides which window it opens.
// Read at each login (luCorpUi/server.js readSource and luCommand/server.js readClientSource), so a
// change applies to players who log in after it, and after a restart.

const MODES = Object.freeze(["tokeiito", "ours"]);
const DEFAULT_MODE = "tokeiito";
const CONFIG_KEY = "luCorpUiMode";

// Owner order 24 Nov 11:07: LU Corp v2 is parked until after 1.0. Every login gets Tokeiito's LU Corp window whatever xeve
// holds (the Monitor no longer offers the switch; an older saved "ours" is ignored). All v2 code stays, and
// tests/luCorpUi*.test.js drive it by passing the mode in. Set false to bring the switch back (featureSettings.js).
const V2_PARKED = true;

// What the config holds: anything not a known mode (a missing key, an older config) reads as the default.
function storedMode(config) {
  const value = config ? config.luCorpUiMode : undefined;
  return MODES.includes(value) ? value : DEFAULT_MODE;
}

// The window players get.
function readMode(config) {
  return V2_PARKED ? DEFAULT_MODE : storedMode(config);
}

module.exports = { CONFIG_KEY, DEFAULT_MODE, MODES, V2_PARKED, readMode, storedMode };
