"use strict";

// The Living Universe modules that space/runtime.js ticks, as descriptors.
//
// Discovered the way ../flightFamilies/index.js discovers families: drop a file
// in here and it registers. Adding a top-level module used to mean copy-pasting
// another try/catch into stock server/src/space/runtime.js, which is a hand-merge
// at every EveJS release (docs/PORTING.md § your own edits are a port cost too).
// It costs no core edit now.
//
// REGISTRATION order is filename order. TICK order is the descriptor's `order`
// field, and that is the one that is load-bearing:
//
//   10 ambientTraffic   30 livingConflict
//   20 livingEconomy    40 livingUniverse (the population)
//   25 livingRoaming
//
// Filename order stopped mattering when the modules started passing values to
// each other. A module declares the pass slots it produces and consumes, and
// host.validateSlotGraph() below checks that every consumer is ordered after its
// producer -- so a new module in the wrong place is a require-time throw naming
// both ids, not a subtle stale read. Choose an `order`; do not rename a file to
// move it.

const fs = require("fs");
const path = require("path");

// A registration failure names the file it was on, not just the loop.
//
// The host's own message is built from the descriptor, so a file that is not a
// descriptor at all reports `"?" is missing required field "id"` — the `"?"`
// being the placeholder for an absent `id`. The filename is the only fact the
// reader needs and it was the one fact the message did not carry; the stack
// pointed at the loop below rather than at the file the loop was on. That cost a
// debugging cycle on 2026-08-29 with two candidate files in the directory.
//
// The second clause matters as much as the first, because the reader's next
// question is "then where does my file go" — see
// `../livingModuleClamps.js`, which sits one directory up for exactly this
// reason and carries a comment saying so.
function registerLivingModules(host) {
  const files = fs.readdirSync(__dirname)
    .filter((name) => name.endsWith(".js") && name !== "index.js")
    .sort();
  for (const name of files) {
    try {
      host.register(require(path.join(__dirname, name)));
    } catch (error) {
      const reason = error && error.message
        ? String(error.message).replace(/^Living module registration failed:\s*/, "")
        : String(error);
      throw new Error(
        `Living module registration failed for "${name}": ${reason} — ` +
        "livingModules/ holds descriptors only; a helper or data file belongs " +
        "one directory up, beside livingModuleClamps.js.",
        { cause: error },
      );
    }
  }
  // Only checkable once the whole directory is registered: a module may be
  // registered before the one that produces a slot it consumes, so the pass-slot
  // graph is not a fact until the loop above finishes. Still require time, never
  // tick time.
  host.validateSlotGraph();
  return host;
}

module.exports = registerLivingModules;
