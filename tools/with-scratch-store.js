#!/usr/bin/env node
"use strict";

// Run a one-off script against a throwaway game store.
//
// WHY THIS EXISTS
//
// server/src/gameStore/index.js refuses to open unless the process attests that
// its store is a disposable directory -- but only when it can tell it is inside
// a node:test process (assertNodeTestIsolationBeforeOpen). A plain
// `node script.js` is not that, so it gets no guard and no warning, and
// docs/RUNNING.md's recipe for running a script by hand tells you to declare
// EVEJS_GAMESTORE_OWNER_ROLE=world -- which is full write access to the played
// world. On 2026-08-28 a smoke script written that way rewrote dev's living
// universe state and the ledger removed 5,000 actors and 2,790 flights. It read
// as an ordinary successful write.
//
// Setting the store variables by hand does not help: without
// EVEJS_TEST_STORE_ISOLATED=1 and the attestation file that
// server/tests/helpers/isolatedGameStore.js writes, they are read but the
// process was never going to be checked in the first place.
//
// So this is the sanctioned guard made reachable from a command. It reuses the
// same two helpers the test lane uses -- nothing here is a second
// implementation of isolation -- and prints the store root it built, so
// "throwaway world" is something you type rather than something you have to
// know.
//
//   node tools/with-scratch-store.js scratch/probe.js
//   node tools/with-scratch-store.js --reference scratch/probe.js
//   node tools/with-scratch-store.js --world --keep scratch/probe.js -- --verbose
//
// FLAGS
//
//   --reference   Junction the static reference tables (item types, dogma,
//                 skills, NPC authoring) into the scratch store, so anything
//                 that resolves a type or validates a fit works. Read-only
//                 data; the junctions are unlinked on exit.
//   --world       --reference plus the static universe, so space/runtime.js can
//                 bootstrap a real scene. Costs about two seconds.
//   --keep        Do not delete the scratch store on exit; print its path so
//                 you can look at what the script wrote.
//   --            Everything after it is passed to the script untouched.
//
// FLAGS GO BEFORE THE SCRIPT NAME. Everything after it belongs to the script, so
// `with-scratch-store.js probe.js --reference` runs against an empty store and
// every type lookup returns null -- which reads as a machine with no generated
// reference data rather than as a typo. The wrapper warns when it finds one of
// its own flags in the passthrough; `--` silences that for a script that really
// does take `--reference` itself.
//
// A bare scratch store is EMPTY. That is deliberate and it is not a working
// world: item types, dogma, skills and solar systems all read as empty, so
// anything validating a fit fails on every hull. --reference and --world are
// how you get a store with something in it -- see
// server/tests/helpers/referenceData.js, which owns both table lists.
//
// TWO ENV DEFAULTS THIS SETS FOR YOU
//
//   EVEJS_SPACE_RUNTIME_AUTOSTART=0   Merely requiring space/runtime.js builds
//                                     the world and starts the 100 ms tick, and
//                                     140 of the 206 services reach it
//                                     transitively. A script that wants the tick
//                                     sets the variable itself; this only fills
//                                     it in when it is unset.
//   EVEJS_TEST_WORLD=1                Under --world only. referenceData reads it
//                                     once at require time, so it has to be set
//                                     before that module loads, not before
//                                     linkWorldData() is called.
//
// WHAT THIS DOES NOT DO
//
// It cannot stop a script that never opens gameStore from writing to
// _local/ by hand, and it does not sandbox the filesystem. It removes the one
// failure that has actually happened: a script that opens the game store the
// ordinary way, believing it is disposable.

const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");
const HELPERS = path.join(REPO_ROOT, "server", "tests", "helpers");

function usage(exitCode) {
  const stream = exitCode === 0 ? process.stdout : process.stderr;
  stream.write(
    [
      "Run a script against a throwaway game store instead of the played world.",
      "",
      "Usage:",
      "  node tools/with-scratch-store.js [--reference|--world] [--keep] <script.js> [-- args...]",
      "",
      "  --reference  link static reference data (item types, dogma, skills, NPC authoring)",
      "  --world      --reference plus the static universe, so a real scene can be built",
      "  --keep       leave the scratch store on disk and print its path",
      "",
      "Flags go BEFORE the script name. Anything after it is passed to the script,",
      "so `probe.js --reference` gives you an empty store and no reference data.",
      "",
      "Without --reference the scratch store is empty: every type lookup and fit",
      "validation fails, which is correct but is not a working world.",
      "",
    ].join("\n"),
  );
  process.exit(exitCode);
}

// The flags this wrapper owns. Kept as a list rather than left implicit in the
// parser below, because the misplaced-flag warning has to be able to recognise
// one after it has already been handed to the script.
const KNOWN_FLAGS = new Set(["--reference", "--world", "--keep", "--help", "-h"]);

function parseArgs(argv) {
  const options = { reference: false, world: false, keep: false };
  const rest = [];
  let script = null;
  let passthrough = false;
  // Arguments swept up by the script-name passthrough below, as opposed to ones
  // the caller put after an explicit `--`. Only the first kind can be a typo.
  const implicitArgs = [];
  let implicitPassthrough = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (passthrough) {
      rest.push(arg);
      // A `--` reached here means the caller wrote the separator after the
      // script path -- redundant, but it says plainly that what follows is meant
      // for the script, so nothing after it can be a misplaced wrapper flag.
      if (implicitPassthrough) {
        if (arg === "--") implicitPassthrough = false;
        else implicitArgs.push(arg);
      }
      continue;
    }
    if (arg === "--") {
      passthrough = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      usage(0);
    }
    if (arg === "--reference") {
      options.reference = true;
      continue;
    }
    if (arg === "--world") {
      options.world = true;
      continue;
    }
    if (arg === "--keep") {
      options.keep = true;
      continue;
    }
    if (arg.startsWith("-")) {
      process.stderr.write(`unknown flag: ${arg}\n\n`);
      usage(1);
    }
    if (script === null) {
      script = arg;
      // Anything after the script name belongs to the script, so a caller does
      // not have to remember the `--` separator for the common case.
      passthrough = true;
      implicitPassthrough = true;
      continue;
    }
    rest.push(arg);
  }

  // The cost of the convenience above: `... probe.js --reference` reads as an
  // argument for probe.js, probe.js ignores it, and the run silently gets an
  // empty store. That looks exactly like a machine with no generated reference
  // data, so it is worth naming rather than leaving to whoever re-reads --help.
  const misplaced = implicitArgs.filter((arg) => KNOWN_FLAGS.has(arg));

  return { options, script, rest, misplaced };
}

function main() {
  const { options, script, rest, misplaced } = parseArgs(process.argv.slice(2));
  if (!script) {
    process.stderr.write("no script given\n\n");
    usage(1);
  }

  const scriptPath = path.resolve(script);
  if (!fs.existsSync(scriptPath)) {
    process.stderr.write(`no such script: ${scriptPath}\n`);
    process.exit(1);
  }

  // The world lane's linker reads this once, at require time, so it has to be
  // set before referenceData is loaded -- not before it is called.
  if (options.world) {
    process.env.EVEJS_TEST_WORLD = "1";
  }
  // Requiring space/runtime.js constructs the world and starts the 100 ms tick.
  // A script that wants the tick can turn it back on; a script that merely
  // reaches it transitively should not pay for it.
  if (!process.env.EVEJS_SPACE_RUNTIME_AUTOSTART) {
    process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";
  }

  // isolatedGameStore registers its delete-on-exit hook while it is being
  // required, so this has to be set first or the flag reads too late.
  if (options.keep) {
    process.env.EVEJS_TEST_STORE_KEEP = "1";
  }

  // This is the whole point: the sanctioned author writes the attestation, so
  // gameStore's own guard is the thing keeping the played world safe rather
  // than anything in this file.
  const { isolation } = require(path.join(HELPERS, "isolatedGameStore.js"));

  let linkage = null;
  if (options.reference || options.world) {
    const referenceData = require(path.join(HELPERS, "referenceData.js"));
    linkage = options.world
      ? referenceData.linkWorldData()
      : referenceData.linkReferenceData();
    if (!linkage.available) {
      process.stderr.write(`scratch store has no linked data: ${linkage.reason}\n`);
      process.exit(1);
    }
  }

  const what = options.world
    ? `reference + static universe (${linkage.linked.length} tables linked)`
    : options.reference
      ? `reference data (${linkage.linked.length} tables linked)`
      // The empty store is the documented default and is not a working world.
      // Left as the bare word "empty" it reads as a fact rather than as the
      // reason every type lookup below it is about to return null.
      : "EMPTY -- no item types, dogma, skills or universe, so every type lookup " +
        "returns null and every fit fails. Pass --reference or --world for a store " +
        "with something in it.";
  process.stdout.write(
    `[scratch-store] ${isolation.storeRoot}\n` +
      `[scratch-store] contents: ${what}\n` +
      `[scratch-store] running ${scriptPath}\n`,
  );

  // Last thing before the script's own output, because that is where it is read.
  if (misplaced.length > 0) {
    process.stderr.write(
      `[scratch-store] WARNING: ${misplaced.join(" ")} came after the script name, so ` +
        `${misplaced.length > 1 ? "they were" : "it was"} passed to the script instead of to ` +
        "this wrapper.\n" +
        "[scratch-store] Flags go first:\n" +
        `[scratch-store]   node tools/with-scratch-store.js ${misplaced.join(" ")} ${script}\n` +
        "[scratch-store] Put `--` before them if the script really is meant to receive them.\n",
    );
  }

  if (options.keep) {
    process.on("exit", () => {
      process.stdout.write(`[scratch-store] kept: ${isolation.storeRoot}\n`);
    });
  }

  // argv[1] is what a script's own `require.main === module` check and its
  // argument parsing both read, so rewrite both rather than only appending.
  process.argv = [process.argv[0], scriptPath, ...rest];
  require(scriptPath);
}

main();
