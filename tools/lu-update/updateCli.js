#!/usr/bin/env node
"use strict";

// The install and update commands of the one LU tool, `node tools/lu-update.js`. That tool hands
// install, update, undo-update and confirm-update to run() below. This file stays as a thin alias
// with the same commands. Guide: docs/LU-UPDATE-UPDATE.md.
//
//   node <release>/tools/lu-update.js install [<unpacked-release>] --install <new-folder> [--dry-run] [--yes]
//   node <new release>/tools/lu-update.js update --install <your install> [--dry-run] [--yes] [--label x]
//                                               [--expect-plan <sha256 of the plan the dry run printed>]
//   node tools/lu-update.js update <unpacked release folder> [--dry-run] [--yes]   (run from the install)
//   node tools/lu-update.js undo-update [--backup <name>] [--yes] [--install <dir>]
//   node tools/lu-update.js confirm-update [--install <dir>]
//
// One run, no separate dry run for scripts: the plan is printed, confirmed and executed by the
// same command; --expect-plan (fw5 piece D) refuses PLAN_CHANGED unless the executed plan hashes
// to the approved value, at confirmation time and again at write time. Every step is timed
// (result steps[] + the "Steps:" log line) and a small progress file
// (_backup/lu-data/.lu-update-progress.json) is rewritten atomically while the run is on.
//
// An install made before this tool existed has no copy of it, so an update is normally run from
// the NEW release with --install pointing at the install. Without --install, update targets the
// tree this file sits in.

const path = require("node:path");
const readline = require("node:readline");
const { parseArgs: parseOptions } = require("node:util");

const update = require("./update.js");
const repair = require("./repair.js");
const linuxConf = require("./linuxConf.js");
const firstStart = require("./firstStart.js");
const recommendedFlips = require("./recommendedFlips.js");

const OWN_TREE = path.resolve(__dirname, "..", "..");

// The target rule (owner, 5 Dec 2026): the folder to update is EITHER the last-updated LU folder
// OR the new named folder, and only when its config/version.json holds the release's EveJS version.
// A named folder is checked as given; with none, the tool's own tree is used when it is a usable
// target (the documented "run it from the install" form). No fixed folder name and no default: a
// wrong or missing target refuses and asks. A refused own tree is never replaced by searching the
// owner drive: that would update a folder the owner did not name (owner rule, 5 Dec 2026).
// `ownTree` is a test seam for the tree this file sits in; nothing else sets it.
function pickUpdateTarget(args, pkg, { ownTree = OWN_TREE } = {}) {
  const expected = linuxConf.readEvejsVersion(pkg);
  if (typeof args.install === "string") return linuxConf.resolveTarget({ folder: path.resolve(args.install), expectedEvejsVersion: expected }).folder;
  return linuxConf.resolveTarget({ folder: ownTree, expectedEvejsVersion: expected }).folder;
}
const INSTALL_USAGE = "Usage: node tools/lu-update.js install [<unpacked-release>] --install <new-folder> [--dry-run] [--yes]";

// UPD-03: the options each command reads. A name not listed for its command is refused with this
// list (never ignored: a typo such as --dryrun used to run a REAL update). Flags take no value, so
// they never swallow the next word (--json <release> used to eat the release folder).
const BOOLEAN_OPTIONS = new Set(["yes", "dry-run", "require-fast", "json", "help", "auto", "auto-red"]);
const COMMAND_OPTIONS = Object.freeze({
  update: ["install", "label", "expect-plan", "dry-run", "yes", "require-fast", "json", "help"],
  "hot-apply": ["install", "label", "dry-run", "yes", "json", "help"],
  repair: ["install", "dry-run", "yes", "json", "help"],
  "undo-repair": ["install", "backup", "yes", "json", "help"],
  "build-market": ["install", "json", "help"],
  migrate: ["install", "dry-run", "yes", "json", "help"],
  "move-world": ["from", "dry-run", "yes", "json", "help"],
  "undo-update": ["install", "backup", "yes", "json", "help", "auto-red"],
  "undo-migration": ["install", "backup", "yes", "json", "help", "auto-red"],
  "confirm-update": ["install", "auto", "json", "help"],
  "first-start-watch": ["install", "pid", "nonce", "help"],
  recover: ["install", "json", "help"],
  status: ["install", "json", "help"],
  "create-receipts": ["install", "package", "commit", "evejs-version", "files-from", "repository", "help"],
  "rewrite-linux-conf": ["install", "help"],
});
// Help text for the commands that had none (the others keep their own line below).
const COMMAND_HELP = Object.freeze({
  update: "Usage: node tools/lu-update.js update [<release folder>] [--install <install>] [--dry-run] [--yes] [--label <text>] [--expect-plan <hash>] [--require-fast] [--json]",
  "hot-apply": "Usage: node tools/lu-update.js hot-apply [<release folder>] [--install <install>] [--dry-run] [--yes] [--label <text>] [--json]",
  "move-world": "Usage (in the NEW LU folder): node tools/lu-update.js move-world --from \"<old LU folder>\" [--dry-run] [--yes] [--json]",
  recover: "Usage: node tools/lu-update.js recover [--install <folder>] [--json]",
  status: "Usage: node tools/lu-update.js status [--install <folder>] [--json]",
  "confirm-update": "Usage: node tools/lu-update.js confirm-update [--install <folder>] [--auto] [--json]",
  "create-receipts": "Usage: node tools/lu-update.js create-receipts --install <new-folder> --package <release> --commit <40-hex> --evejs-version <version> [--files-from <list>]",
  "rewrite-linux-conf": "Usage: node tools/lu-update.js rewrite-linux-conf --install <new-folder>",
});
const ALL_COMMANDS = "Commands: install, update, hot-apply, repair, undo-repair, migrate, move-world, build-market, undo-update, confirm-update (and recover, status). Use node tools/lu-update.js; see docs/LU-UPDATE-UPDATE.md.";

// Every option name the parser saw (a Symbol key: no option name can overwrite it).
const SEEN = Symbol("seenOptions");

function unknownOptions(command, args) {
  const valid = COMMAND_OPTIONS[command];
  if (!valid) return [];
  return args[SEEN].filter((name) => !valid.includes(name));
}

function parseArgs(argv) {
  const out = { _: [], [SEEN]: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-y") out[SEEN].push("yes");
    else if (arg === "-h") out[SEEN].push("help");
    else if (arg.startsWith("--")) out[SEEN].push(arg.includes("=") ? arg.slice(2, arg.indexOf("=")) : arg.slice(2));
    else if (/^-[^-]/.test(arg)) out[SEEN].push(arg);
    if (arg === "--yes" || arg === "-y") out.yes = true;
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--require-fast") out.requireFast = true;
    else if (arg === "-h") out.help = true;
    else if (/^-[^-]/.test(arg)) continue;
    else if (arg.startsWith("--") && arg.includes("=")) {
      // --name=value equals form (fw5 D fix): parsed, never silently ignored. A boolean flag with a
      // value (--dry-run=false) is refused: it would otherwise run a real update.
      const eq = arg.indexOf("=");
      const name = arg.slice(2, eq);
      if (BOOLEAN_OPTIONS.has(name)) throw new Error(`--${name} takes no value (got ${arg}).`);
      out[name] = arg.slice(eq + 1);
    } else if (arg.startsWith("--")) {
      const next = argv[i + 1];
      if (BOOLEAN_OPTIONS.has(arg.slice(2)) || next === undefined || next.startsWith("--")) out[arg.slice(2)] = true;
      else {
        out[arg.slice(2)] = next;
        i += 1;
      }
    } else out._.push(arg);
  }
  return out;
}

function parseInstallArgs(argv) {
  const { values, positionals, tokens } = parseOptions({
    args: argv.slice(1),
    allowPositionals: true,
    tokens: true,
    options: {
      install: { type: "string" },
      "dry-run": { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (positionals.length > 1) throw new Error("Name at most one unpacked LU release folder.");
  if (tokens.filter((token) => token.kind === "option" && token.name === "install").length > 1) {
    throw new Error("Name one destination with --install.");
  }
  return { ...values, dryRun: values["dry-run"], _: ["install", ...positionals] };
}

function ask(io, lines) {
  for (const line of lines) io.out(line);
  if (!io.stdin || !io.stdin.isTTY) {
    io.out("No terminal to ask; run again with --yes to go ahead.");
    return Promise.resolve(false);
  }
  const rl = readline.createInterface({ input: io.stdin, output: io.stdout });
  return new Promise((resolve) => {
    rl.question("Continue? (y/n) ", (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(String(answer).trim()));
    });
  });
}

function printRefusals(io, result) {
  for (const r of result.refusals || []) {
    io.err(r.message);
    if (r.nothingChanged) io.err("Nothing was changed.");
    if (r.next) io.err(`Next: ${r.next}`);
  }
  for (const w of result.warnings || []) io.err(`Warning: ${w}`);
}

// The tool's exit codes: 2 refused before changing anything; 1 the run failed (also when it was
// put back), or it stopped and needs recover.
const FAILED_CODES = new Set([
  "INSTALL_FAILED", "INSTALL_ROLLBACK_FAILED", "UPDATE_FAILED", "UPDATE_ROLLBACK_FAILED", "RECOVER_FAILED", "CRASHED",
]);
function exitCodeOf(result) {
  if (result.crashed) return 1;
  const refusals = result.refusals || [];
  return refusals.length && refusals.every((r) => r.nothingChanged !== false && !FAILED_CODES.has(r.code)) ? 2 : 1;
}

/** run(argv, { deps?, io?, ownTree? }) -> exit code. */
async function run(argv, options = {}) {
  const io = options.io || {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    stdin: process.stdin,
    stdout: process.stdout,
  };
  // --expect-plan belongs to update (fw5 D): every other command, hot-apply included, refuses it.
  if (argv[0] !== "update" && argv.some((a) => a === "--expect-plan" || a.startsWith("--expect-plan="))) {
    io.err("--expect-plan belongs to the update command.");
    io.err("Nothing was changed.");
    return 2;
  }
  let args;
  try {
    args = argv[0] === "install" ? parseInstallArgs(argv) : parseArgs(argv);
  } catch (error) {
    io.err(error.message);
    io.err(INSTALL_USAGE);
    io.err("Nothing was changed.");
    return 2;
  }
  const command = args._[0];
  if (!command && args.help) {
    io.out(ALL_COMMANDS);
    return 0;
  }
  // --help never acts; an unknown option refuses before anything runs (UPD-03).
  if (args.help && COMMAND_HELP[command]) {
    io.out(COMMAND_HELP[command]);
    return 0;
  }
  const unknown = unknownOptions(command, args);
  if (unknown.length) {
    io.err(`Unknown option${unknown.length > 1 ? "s" : ""}: ${unknown.map((n) => (n.startsWith("-") ? n : `--${n}`)).join(", ")}.`);
    io.err(`${command} accepts: ${COMMAND_OPTIONS[command].filter((n) => n !== "help").map((n) => `--${n}`).join(", ")} (and --help).`);
    io.err("Nothing was changed.");
    return 2;
  }
  const deps = options.deps;
  const common = { deps, yes: Boolean(args.yes), confirm: (lines) => ask(io, lines), log: args.json ? () => {} : (line) => io.out(line) };

  let result;
  if (command === "install") {
    if (args.help) {
      io.out(INSTALL_USAGE);
      return 0;
    }
    if (!args.install?.trim()) {
      io.err("Name the new destination folder with --install.");
      io.err(INSTALL_USAGE);
      io.err("Nothing was changed.");
      return 2;
    }
    const target = path.resolve(args.install);
    const pkg = args._[1] ? path.resolve(args._[1]) : OWN_TREE;
    const { installRelease } = require("./install.js");
    result = await installRelease(target, pkg, { ...common, dryRun: Boolean(args.dryRun) });
    if (result.ok && !args.json) {
      for (const line of result.lines || []) io.out(line);
      if (result.dryRun) io.out("Dry run: nothing was changed.");
      else if (result.message) io.out(result.message);
    }
  } else if (command === "create-receipts") {
    // A new folder (stock install + the LU overlay) has no launcher receipts; this writes both.
    const install = typeof args.install === "string" ? path.resolve(args.install) : OWN_TREE;
    try {
      const filesFrom = typeof args["files-from"] === "string" ? args["files-from"] : null;
      const files = filesFrom ? require("node:fs").readFileSync(filesFrom, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : undefined;
      const made = require("./fullTree.js").createDirectDeployReceipts({
        installRoot: install, packageRoot: typeof args.package === "string" ? path.resolve(args.package) : "", commit: typeof args.commit === "string" ? args.commit : "", evejsVersion: typeof args["evejs-version"] === "string" ? args["evejs-version"] : "",
        files, ...(typeof args.repository === "string" ? { repository: args.repository } : {}),
      });
      io.out(`Launcher receipts created for ${install}: ${made.files} files, tree ${made.sourceTreeSha256}.`);
      return 0;
    } catch (error) {
      io.err(error.message);
      io.err("Nothing was changed.");
      io.err("Usage: node tools/lu-update.js create-receipts --install <new-folder> --package <release> --commit <40-hex> --evejs-version <version> [--files-from <list>]");
      return 2;
    }
  } else if (command === "rewrite-linux-conf") {
    // The new folder's .evejs-linux.conf still names the stock folder it was copied from.
    const install = typeof args.install === "string" ? path.resolve(args.install) : OWN_TREE;
    try {
      const made = require("./linuxConf.js").rewriteLinuxConfRepo({ installRoot: install });
      io.out(made.changed ? `Rewrote ${made.line} in ${install}/.evejs-linux.conf.` : "The conf already names this folder.");
      return 0;
    } catch (error) {
      io.err(error.message);
      io.err("Nothing was changed.");
      return 2;
    }
  } else if (command === "update") {
    const pkg = args._[1] ? path.resolve(args._[1]) : OWN_TREE;
    let install;
    try {
      install = pickUpdateTarget(args, pkg, { ownTree: options.ownTree });
    } catch (error) {
      io.err(error.message);
      io.err("Nothing was changed.");
      return 2;
    }
    if (install === pkg) {
      io.err("Name the release folder or the install: 'update --install <your install>' from the new release, or 'update <release folder>' from the install.");
      io.err("Nothing was changed.");
      return 2;
    }
    // A fast-class update whose good first start was never confirmed (its watcher died)
    // confirms here instead of refusing the new update as unconfirmed (fw5 sec 2.4).
    if (!args.dryRun) await firstStart.maybeCatchUpConfirm(install, { deps });
    // fw5 piece D: --expect-plan <sha256>. The plan hash comes from a dry run of the same install
    // and release (it prints "Plan hash <sha>"); the run refuses PLAN_CHANGED when the plan it
    // executes is not the approved one.
    let expectPlan = null;
    if (args["expect-plan"] !== undefined) {
      expectPlan = String(args["expect-plan"]).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(expectPlan)) {
        io.err("--expect-plan wants the 64-character plan hash the dry run prints (the \"Plan hash <sha256>\" line).");
        io.err("Nothing was changed.");
        return 2;
      }
    }
    result = await update.updateInstall(install, pkg, {
      ...common, dryRun: Boolean(args.dryRun), label: typeof args.label === "string" ? args.label : undefined,
      ...(expectPlan ? { expectPlan } : {}),
      ...(args.requireFast ? { requireFast: true } : {}),
    });
    if (result.ok && result.dryRun && !args.json) {
      for (const line of result.lines) io.out(line);
      io.out("Dry run: nothing was changed.");
    }
  } else if (command === "hot-apply") {
    // Program files only (no world/market step); everything else is refused with 'use the full update'.
    const pkg = args._[1] ? path.resolve(args._[1]) : OWN_TREE;
    let install;
    try {
      install = pickUpdateTarget(args, pkg, { ownTree: options.ownTree });
    } catch (error) {
      io.err(error.message);
      io.err("Nothing was changed.");
      return 2;
    }
    if (install === pkg) {
      io.err("Name the release folder or the install: 'hot-apply --install <your install>' from the new release, or 'hot-apply <release folder>' from the install.");
      io.err("Nothing was changed.");
      return 2;
    }
    result = await update.hotApply(install, pkg, { ...common, dryRun: Boolean(args.dryRun), label: typeof args.label === "string" ? args.label : undefined });
    if (result.ok && result.dryRun && !args.json) {
      for (const line of result.lines) io.out(line);
      io.out("Dry run: nothing was changed.");
    }
  } else if (command === "repair") {
    if (args.help) { io.out("Usage: node tools/lu-update.js repair [<release folder>] [--install <folder>] [--dry-run] [--yes] [--json]"); return 0; }
    const install = typeof args.install === "string" ? path.resolve(args.install) : OWN_TREE;
    const pkg = args._[1] ? path.resolve(args._[1]) : OWN_TREE;
    result = await repair.repairInstall(install, pkg, { ...common, deps: deps && deps.repair, dryRun: Boolean(args.dryRun) });
    if (result.ok && !args.json) for (const line of result.lines || []) io.out(line);
    if (result.ok && result.dryRun && !args.json) io.out("Dry run: nothing was changed.");
  } else if (command === "undo-repair") {
    if (args.help) { io.out("Usage: node tools/lu-update.js undo-repair [--install <folder>] [--backup <name>] [--yes] [--json]"); return 0; }
    const install = typeof args.install === "string" ? path.resolve(args.install) : OWN_TREE;
    result = await repair.undoRepair(install, { ...common, deps: deps && deps.repair, backup: typeof args.backup === "string" ? args.backup : undefined });
    if (result.ok && !args.json) for (const line of result.lines || []) io.out(line);
  } else if (command === "build-market") {
    if (args.help) { io.out("Usage: node tools/lu-update.js build-market [--install <folder>] [--json]"); return 0; }
    const install = typeof args.install === "string" ? path.resolve(args.install) : OWN_TREE;
    result = await update.buildMarket(install, { deps, onOutput: args.json ? () => {} : chunk => io.out(String(chunk).trimEnd()) });
    if (result.ok && !args.json) for (const line of result.lines || []) io.out(line);
  } else if (command === "migrate") {
    if (args.help) { io.out("Usage: node tools/lu-update.js migrate [--install <folder>] [--dry-run] [--yes] [--json]"); return 0; }
    const install = typeof args.install === "string" ? path.resolve(args.install) : OWN_TREE;
    result = await update.migrateSavedWorld(install, { ...common, dryRun: Boolean(args.dryRun) });
    if (result.ok && !args.json) for (const line of result.lines || []) io.out(line);
  } else if (command === "move-world") {
    // Always into the folder this tool stands in: a world is never moved into a folder nobody opened.
    // The Windows shell hands a quoted path that ends in a backslash over with the quote still on it.
    if (typeof args.from !== "string" || !args.from.trim() || args._.length > 1) {
      io.err(args._.length > 1 ? "Put the old folder's path in quotes." : "Name the old LU folder with --from.");
      io.err(COMMAND_HELP["move-world"]);
      io.err("Nothing was changed.");
      return 2;
    }
    result = await require("./moveWorld.js").moveWorld(options.ownTree || OWN_TREE, args.from.replace(/"$/, ""), { ...common, ...options.moveWorld, dryRun: Boolean(args.dryRun) });
    if (result.ok && !args.json) {
      for (const line of result.lines || []) io.out(line);
      if (result.dryRun) io.out("Dry run: nothing was changed.");
    }
  } else if (command === "undo-update" || command === "undo-migration") {
    if (args.help) {
      io.out(`Usage: node tools/lu-update.js ${command} [--install <folder>] [--backup <name>] [--yes] [--json]`);
      return 0;
    }
    const install = typeof args.install === "string" ? path.resolve(args.install) : OWN_TREE;
    // Its last line comes through the log already. --auto-red marks an undo the first-start
    // watcher ran on its own (it always passes --yes too); the undo itself is unchanged.
    result = await update.undoUpdate(install, { ...common, dataOnly: command === "undo-migration",
      autoRed: args["auto-red"] === true,
      backup: typeof args.backup === "string" ? args.backup : undefined });
  } else if (command === "confirm-update") {
    // --auto marks a confirmation the first-start watcher or its catch-up ran on its own;
    // every receipt check is the same as a hand-run confirm-update.
    result = await update.confirmUpdate(typeof args.install === "string" ? path.resolve(args.install) : OWN_TREE,
      { deps, auto: args.auto === true, log: common.log });
    if (result.ok && !args.json) {
      for (const line of result.lines || []) io.out(line);
      io.out(result.message);
    }
  } else if (command === "first-start-watch") {
    // Detached watcher of one first start (spawned by the server-start guard; runnable by hand).
    if (args.help) {
      io.out("Usage: node tools/lu-update.js first-start-watch --install <folder> --pid <pid> --nonce <nonce>");
      return 0;
    }
    const install = typeof args.install === "string" ? path.resolve(args.install) : OWN_TREE;
    const pid = Number(args.pid), nonce = typeof args.nonce === "string" ? args.nonce : null;
    if (!Number.isInteger(pid) || pid <= 0 || !nonce) {
      io.err("first-start-watch needs --install <folder> --pid <pid> --nonce <nonce>.");
      io.err("Nothing was changed.");
      return 2;
    }
    const outcome = await firstStart.watchFirstStart({ installRoot: install, pid, nonce, log: (line) => io.out(line) });
    return outcome.done === "rollback-refused" || outcome.done === "confirm-refused" ? 1 : 0;
  } else if (command === "recover") {
    result = await update.recover(typeof args.install === "string" ? path.resolve(args.install) : OWN_TREE, { deps });
    if (result.ok && !args.json) {
      io.out(result.action === "none" ? "Nothing to recover." : `Recovered: ${result.action}.`);
      for (const line of require("./backup.js").removalLines(result.pruned)) io.out(line);
      for (const line of result.lines || []) io.out(line);
    }
  } else if (command === "status") {
    const install = typeof args.install === "string" ? path.resolve(args.install) : OWN_TREE;
    // A good first start whose watcher died confirms here (fw5 sec 2.4); everything it reads
    // is read-only until confirm-update actually runs.
    await firstStart.maybeCatchUpConfirm(install, { deps });
    const status = update.getUpdateStatus(install, { deps });
    io.out(status.message || (status.unfinished ? `An LU ${status.op} did not finish.` : "No restore or update is unfinished."));
    if (status.awaitingConfirm) {
      io.out(`Update waiting for confirm-update: ${status.awaitingConfirm}.`);
      if (status.startup?.message) io.out(status.startup.message);
      else if (status.startup?.ready) io.out("Verified Game startup.");
    }
    const firstStartView = firstStart.firstStartStatus(install, { deps });
    for (const line of firstStartView?.lines || []) io.out(line);
    if (firstStartView?.next) io.out(`Next: ${firstStartView.next}`);
    for (const line of status.leftoverLines || []) io.out(line);
    for (const line of (status.space && status.space.lines) || []) io.out(line);
    for (const line of (status.market && status.market.lines) || []) io.out(line);
    return status.unfinished ? 1 : 0;
  } else {
    io.err(ALL_COMMANDS);
    return 2;
  }
  if (args.json) { io.out(JSON.stringify(result)); return result.ok ? 0 : exitCodeOf(result); }
  if (!result.ok) {
    printRefusals(io, result);
    return exitCodeOf(result);
  }
  for (const w of result.warnings || []) io.err(`Warning: ${w}`);
  // UPD-01 (option B): print, never edit, the settings flips this release recommends.
  if (command === "update" && !args.dryRun) {
    for (const line of recommendedFlips.flipLines(path.resolve(args.install || OWN_TREE), options.recommendedFlips || recommendedFlips.RECOMMENDED_FLIPS)) io.out(line);
  }
  return 0;
}

module.exports = { run, parseArgs, exitCodeOf, COMMAND_OPTIONS };

if (require.main === module) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
