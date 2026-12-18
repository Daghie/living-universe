"use strict";

// Prove a doctrine refactor left every fit flying the same ship.
//
//   node tools/doctrine-fit/snapshotDoctrineFits.js
//   node tools/doctrine-fit/snapshotDoctrineFits.js --bless --reason "why"
//
// The first form compares every built doctrine against the committed baseline
// and exits non-zero if any ship changed. The second rewrites the baseline, and
// it is the half worth explaining.
//
// **The re-bless path is the design problem this tool has.** Too easy and the
// baseline is updated unread, which is worse than not having it -- a green test
// nobody believes is a test that has stopped working while still passing. Too
// hard and it rots, and the next refactor deletes the file rather than fight
// it. Three things keep it honest, none of them a prompt:
//
//   1. **`--reason` is required.** You cannot bless without saying, in prose,
//      what changed and why. The sentence lands in the baseline's own header,
//      so it is in `git log -p` beside the fits it excuses.
//   2. **The diff is printed before it is written**, in fit terms -- hull,
//      modules, ammo, drones, skills -- rather than as a source diff. What you
//      are blessing is legible without reading any code.
//   3. **The baseline is the review artifact.** It is committed JSON with one
//      entry per doctrine and its keys in sorted order, so `git diff` on it
//      shows exactly which ships moved and how. A blessing that does not match
//      its stated reason is visible to a reviewer who never runs the tool.
//
// Nothing here is interactive, so it works the same in a terminal and in CI.

process.env.EVEJS_LIVING_UNIVERSE_ENABLED = "false";
process.env.EVEJS_LIVING_ECONOMY_ENABLED = "false";
process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";
process.env.EVEJS_SKIP_NPC_STARTUP = "1";

const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");

// Before any product import, exactly as a test does it. The item type registry
// reaches gameStore transitively, and gameStore refuses to open without a
// scratch-store attestation naming this helper as its author. Re-requiring it
// when the caller is a test is a no-op -- it reuses an existing attestation.
require(path.join(repoRoot, "server", "tests", "helpers", "isolatedGameStore"));

const {
  BASELINE_PATH,
  buildCurrentSnapshot,
  readBaseline,
  writeBaseline,
} = require(path.join(__dirname, "doctrineFitBaseline"));
const {
  describeDiff,
  diffSnapshots,
} = require(path.join(__dirname, "normalizeDoctrineFit"));

function parseArgs(argv) {
  const args = { bless: false, reason: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--bless") {
      args.bless = true;
    } else if (arg === "--reason") {
      args.reason = String(argv[index + 1] || "").trim();
      index += 1;
    } else if (arg.startsWith("--reason=")) {
      args.reason = arg.slice("--reason=".length).trim();
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      args.unknown = arg;
    }
  }
  return args;
}

const USAGE = `
Doctrine fit baseline -- proves a refactor changed no ship.

  node tools/doctrine-fit/snapshotDoctrineFits.js
      Compare every built doctrine against the committed baseline.
      Exit 0 if every ship is unchanged, 1 if any fit moved.

  node tools/doctrine-fit/snapshotDoctrineFits.js --bless --reason "<why>"
      Rewrite the baseline. The reason is required and is stored in the file;
      the fit-level diff is printed first, and the baseline's own git diff is
      what a reviewer reads.

The baseline lives at ${path.relative(repoRoot, BASELINE_PATH).split(path.sep).join("/")}.
`.trim();

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (args.unknown) {
    process.stderr.write(`unknown argument ${args.unknown}\n\n${USAGE}\n`);
    return 2;
  }
  if (args.bless && !args.reason) {
    process.stderr.write(
      "--bless needs --reason \"<what changed and why>\". The sentence is written into\n" +
      "the baseline, which is how a re-blessing that nobody read is visible later.\n",
    );
    return 2;
  }

  const current = buildCurrentSnapshot();
  if (!current.available) {
    process.stderr.write(
      `no reference data: ${current.reason}\n` +
      "This needs the generated static tables -- see docs/RUNNING.md.\n",
    );
    return 2;
  }
  if (current.duplicates.length > 0) {
    process.stderr.write(
      `${current.duplicates.length} doctrine ID(s) authored twice, so the baseline would be ` +
      `ambiguous:\n  ${current.duplicates.join("\n  ")}\n`,
    );
    return 2;
  }

  const doctrineCount = Object.keys(current.fits).length;
  const baseline = readBaseline();

  if (!baseline) {
    if (!args.bless) {
      process.stderr.write(
        "no baseline on disk. Take the first one with:\n" +
        "  node tools/doctrine-fit/snapshotDoctrineFits.js --bless --reason \"first baseline\"\n",
      );
      return 2;
    }
    writeBaseline(current, args.reason);
    process.stdout.write(`baseline written: ${doctrineCount} doctrines\n`);
    return 0;
  }

  const diff = diffSnapshots(baseline, current);
  if (!diff.fitChanged && diff.metadataOnly.length === 0) {
    process.stdout.write(
      `${doctrineCount} doctrines, every one flying the ship the baseline recorded\n`,
    );
    return args.bless ? 0 : 0;
  }

  process.stdout.write(
    `${diff.changed.length} changed, ${diff.added.length} added, ${diff.removed.length} removed, ` +
    `${diff.metadataOnly.length} same ship with different metadata keys\n` +
    `${describeDiff(diff)}\n`,
  );

  if (!args.bless) {
    if (!diff.fitChanged) {
      process.stdout.write(
        "\nNo ship changed. Metadata keys moved, which the baseline records but does not " +
        "fail on.\n",
      );
      return 0;
    }
    process.stdout.write(
      "\nIf every line above is a change you meant, re-bless it:\n" +
      "  node tools/doctrine-fit/snapshotDoctrineFits.js --bless --reason \"<why>\"\n",
    );
    return 1;
  }

  writeBaseline(current, args.reason);
  process.stdout.write(`\nbaseline rewritten: ${doctrineCount} doctrines, reason "${args.reason}"\n`);
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { main };
