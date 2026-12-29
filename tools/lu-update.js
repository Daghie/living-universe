#!/usr/bin/env node
"use strict";

// LU update and backup tool (b23 O3). One Node tool for Windows and Linux.
// Spec: docs/specs/b23-update-backup-restore-SPEC.md. Guide: docs/LU-UPDATE-BACKUPS.md.
//
//   node tools/lu-update.js backup [--label <text>] [--with-logs]
//   node tools/lu-update.js list
//   node tools/lu-update.js verify [<backup>]
//   node tools/lu-update.js backup-folder [<folder> | --off]
//   node tools/lu-update.js restore <backup> [--yes]
//   node tools/lu-update.js status [--json]
//   node tools/lu-update.js prune --unfinished [--yes]
//   node tools/lu-update.js recover [--json]
//   node <release>/tools/lu-update.js install --install <new-folder> [--dry-run] [--yes]
//   node <new release>/tools/lu-update.js update --install <install> [--dry-run] [--yes] [--label <text>]
//   node tools/lu-update.js undo-update [--backup <name>] [--yes]
//   node <release>/tools/lu-update.js repair [<release>] --install <install> [--dry-run] [--yes]
//   node tools/lu-update.js undo-repair [--backup <name>] [--yes]
//   node tools/lu-update.js confirm-update
//   node tools/lu-update.js migrate [--dry-run] [--yes] [--json]
//   node tools/lu-update.js move-world --from <old LU folder> [--dry-run] [--yes] [--json]   (run in the NEW folder)
//   node tools/lu-update.js build-market [--json]
//   node tools/lu-update.js moon-pack
//
// update, undo-update and confirm-update are package P5 (tools/lu-update/update.js, guide
// docs/LU-UPDATE-UPDATE.md); recover and status cover restores and updates alike.
//
// The install command requires --install <new-folder>. Other commands default to this tool's folder.
// Exit codes: 0 done, 1 verify found a problem, the run failed, or (status) a run is unfinished,
// 2 refused (nothing changed).

const path = require("node:path");
const backup = require("./lu-update/backup.js");
const restore = require("./lu-update/restore.js");
const update = require("./lu-update/update.js");
const moonPack = require("./lu-update/moonPack.js");
const firstStart = require("./lu-update/firstStart.js");

const RELEASE_COMMANDS = Object.freeze([
  "install", "update", "migrate", "move-world", "build-market", "undo-update", "undo-migration", "confirm-update",
  "create-receipts", "rewrite-linux-conf", "repair", "undo-repair", "first-start-watch", "hot-apply",
]);

const USAGE = [
  "Usage: node tools/lu-update.js <command> [options]",
  "",
  "  backup [--label <text>] [--with-logs]   take a full data backup now",
  "  list                                    show the backups",
  "  verify [<backup>]                       re-check a backup (default: the newest)",
  "  backup-folder [<folder> | --off]        show or set the second backup folder",
  "  restore <backup> [--yes]                put a backup's data back (safety backup first)",
  "  status [--json]                         report an unfinished restore or update, backup size, free space",
  "  prune --unfinished [--yes]              remove unfinished backup folders (names each, asks first)",
  "  recover [--json]                        finish a restore or update that was cut off",
  "  install [<release>] --install <new-folder> [--dry-run] [--yes]  install a full LU release",
  "  update [<release>] [--dry-run] [--yes]  update LU (run from the new release with --install)",
  "  hot-apply [<release>] [--dry-run] [--yes]  apply a program-files-only fix (older route; 'update --require-fast' is the current one)",
  "  undo-update [--backup <name>] [--yes]   go back to before the last update",
  "  repair [<release>] [--dry-run] [--yes]  put changed/missing program files back from the matching release (never touches saves)",
  "  undo-repair [--backup <name>] [--yes]   put back the files the last repair replaced",
  "  undo-migration [--backup <name>] [--yes]   restore the pre-migration data and close its pending update",
  "  migrate [--dry-run] [--yes] [--json]    preserve and migrate this installed tree's saved world",
  "  move-world --from <old LU folder> [--dry-run] [--yes] [--json]   in a NEW LU folder: bring the world over from the old one",
  "  build-market [--json]                   build and verify the native market writer (Rust needed)",
  "  confirm-update                          the first start went fine: unpin the pre-update backup",
  "  first-start-watch --install <folder> --pid <pid> --nonce <nonce>   verify one first start (spawned by the game's start guard)",
  "  create-receipts --install <new-folder> --package <release> --commit <sha> --evejs-version <v>  write the launcher receipts of a fresh folder",
  "  rewrite-linux-conf --install <new-folder>  point the copied .evejs-linux.conf at the new folder",
  "  moon-pack                               make the moon composition pack if the install has none",
  "",
  "  --install <folder>   target folder (required for install, otherwise this tool's folder)",
  "",
].join("\n");

function parse(argv) {
  const args = { command: argv[0] || null, positional: [], label: null, withLogs: false, off: false,
    install: path.resolve(__dirname, ".."), help: false, yes: false, json: false, unfinished: false };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--label") args.label = argv[++i] ?? "";
    else if (arg === "--with-logs") args.withLogs = true;
    else if (arg === "--off") args.off = true;
    else if (arg === "--yes" || arg === "-y") args.yes = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--unfinished") args.unfinished = true;
    else if (arg === "--install") args.install = path.resolve(argv[++i] || ".");
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else args.positional.push(arg);
  }
  if (args.command === "--help" || args.command === "-h") args.help = true;
  return args;
}

function mb(bytes) {
  if (bytes == null) return "?";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function printRefusals(write, refusals) {
  for (const r of refusals) {
    write(`${r.message}\n`);
  }
  if (refusals.every((r) => r.nothingChanged !== false)) write("Nothing was changed.\n");
  const next = refusals[0] && refusals[0].next;
  if (next) write(`Next: ${next}\n`);
}

async function main(argv = process.argv.slice(2), io = {}) {
  const write = io.write || ((s) => process.stdout.write(s));
  if (RELEASE_COMMANDS.includes(argv[0])) {
    // Install and update commands share the update CLI's confirmation and output.
    const updateCli = require("./lu-update/updateCli.js");
    return updateCli.run(argv, {
      deps: io.updateDeps,
      io: {
        out: (line) => write(`${line}\n`),
        err: (line) => write(`${line}\n`),
        stdin: io.interactive === undefined ? process.stdin : { isTTY: Boolean(io.interactive) },
        stdout: process.stdout,
      },
    });
  }
  let args;
  try {
    args = parse(argv);
  } catch (error) {
    write(`${error.message}\n${USAGE}`);
    return 2;
  }
  if (args.help || !args.command) {
    write(USAGE);
    return args.help ? 0 : 2;
  }

  if (args.command === "backup") {
    write("Taking a backup. Servers must be stopped.\n");
    const result = await backup.createBackup(args.install, {
      kind: "manual", label: args.label, withLogs: args.withLogs, deps: io.backupDeps,
      onStep: (step) => {
        if (step === "copied") write("Copied and checked every file.\n");
      },
    });
    if (!result.ok) {
      printRefusals(write, result.refusals);
      return result.refusals[0].code === "BACKUP_FAILED" ? 1 : 2;
    }
    const m = result.backup.manifest;
    write(`Backup done: ${result.backup.path}\n`);
    write(`${m.totals.files} files, ${mb(m.totals.bytes)}.\n`);
    if (result.secondCopy && result.secondCopy.ok) write(`Also copied to ${result.secondCopy.path}\n`);
    for (const w of result.warnings) write(`Warning: ${w}\n`);
    for (const line of backup.removalLines(result.pruned)) write(`${line}\n`);
    return 0;
  }

  if (args.command === "list") {
    const items = backup.listBackups(args.install);
    if (!items.length) {
      write("No backups yet. Run 'node tools/lu-update.js backup' to take one.\n");
      return 0;
    }
    for (const b of items) {
      if (!b.complete) {
        write(`${b.name}  UNFINISHED (never restored from)${b.location === "second" ? "  [second folder]" : ""}\n`);
        continue;
      }
      const parts = [
        b.name, b.kind,
        b.luBundle === null || b.luBundle === undefined ? "LU bundle 0 (no LU stamp)" : `LU bundle ${b.luBundle}`, `EveJS ${b.evejsVersion ?? "?"}`,
        // The whole folder (a pre-update backup also holds program/ and the old node_modules), the
        // same size the removal line names (real-machine test note N4).
        mb(backup.folderBytes(b.path)),
        b.verified ? "verified" : "FAILED VERIFY",
      ];
      if (b.pinned) parts.push("pinned");
      if (b.label) parts.push(`"${b.label}"`);
      if (b.location === "second") parts.push("[second folder]");
      write(`${parts.join("  ")}\n`);
    }
    return 0;
  }

  if (args.command === "verify") {
    let dir;
    if (args.positional[0]) dir = backup.resolveBackup(args.install, args.positional[0]);
    else {
      const newest = backup.listBackups(args.install).find((b) => b.complete);
      if (!newest) {
        printRefusals(write, [backup.refusal("BACKUP_NOT_FOUND", "There is no finished backup to verify.",
          "Run 'node tools/lu-update.js backup' first.")]);
        return 2;
      }
      dir = newest.path;
    }
    const result = await backup.verifyBackup(dir);
    if (result.refusals && result.refusals.length) {
      printRefusals(write, result.refusals);
      return 2;
    }
    if (result.ok) {
      write(`${result.name}: all ${result.checked} files match and every database opens.\n`);
      return 0;
    }
    write(`${result.name}: ${result.problems.length} problem(s):\n`);
    for (const p of result.problems) write(`  ${p.path}: ${p.problem}\n`);
    write("Do not restore from this backup. Use another one from 'list'.\n");
    return 1;
  }

  if (args.command === "backup-folder") {
    if (!args.off && !args.positional[0]) {
      const current = backup.readSettings(args.install).secondBackupFolder;
      write(current ? `Each backup is also copied to ${current}\n` : "No second backup folder is set.\n");
      return 0;
    }
    const result = backup.writeSettings(args.install, { secondBackupFolder: args.off ? null : args.positional[0] });
    if (!result.ok) {
      printRefusals(write, result.refusals);
      return 2;
    }
    const folder = result.settings.secondBackupFolder;
    write(folder ? `Each backup will also be copied to ${folder}\n` : "Backups stay only inside the install now.\n");
    return 0;
  }

  if (args.command === "restore") {
    if (!args.positional[0]) {
      printRefusals(write, [backup.refusal("BACKUP_NOT_FOUND", "Name the backup to restore.",
        "Run 'node tools/lu-update.js list' and pass a name: restore <name>.")]);
      return 2;
    }
    const interactive = io.interactive !== undefined ? io.interactive : Boolean(process.stdin.isTTY);
    if (!args.yes) {
      if (!interactive) {
        printRefusals(write, [backup.refusal("CONFIRM_NEEDED",
          "A restore replaces the current data, so it needs a yes.", "Run it again with --yes.")]);
        return 2;
      }
      const answer = await (io.ask || ask)(
        `Restore ${args.positional[0]}? The current data is backed up first, then replaced. Continue? (y/n) `);
      if (!/^y(es)?$/i.test(String(answer).trim())) {
        write("Nothing was changed.\n");
        return 2;
      }
    }
    write("Restoring. Servers must be stopped.\n");
    const result = await restore.restoreBackup(args.install, args.positional[0], { deps: io.deps });
    if (!result.ok) {
      printRefusals(write, result.refusals);
      return result.refusals[0].nothingChanged === false ? 1 : 2;
    }
    write(`Restored ${result.restored.name}.\n`);
    if (result.safetyBackup) write(`The data from before the restore is in ${result.safetyBackup.name}.\n`);
    for (const line of backup.removalLines(result.pruned)) write(`${line}\n`);
    for (const w of result.warnings) write(`Warning: ${w}\n`);
    return 0;
  }

  if (args.command === "status") {
    // A good fast-class first start whose watcher died confirms here (fw5 sec 2.4).
    await firstStart.maybeCatchUpConfirm(args.install, { deps: io.updateDeps });
    const status = update.getUpdateStatus(args.install, { deps: io.updateDeps });
    const firstStartView = firstStart.firstStartStatus(args.install, { deps: io.updateDeps });
    if (args.json) write(`${JSON.stringify({ ...status, state: undefined, firstStart: firstStartView }, null, 2)}\n`);
    else {
      write(`${status.message}\n`);
      if (status.awaitingConfirm) {
        write(`Update waiting for 'confirm-update': ${status.awaitingConfirm}.\n`);
        if (status.startup?.message) write(`${status.startup.message}\n`);
        else if (status.startup?.ready) write("Verified Game startup.\n");
      }
      for (const line of firstStartView?.lines || []) write(`${line}\n`);
      if (firstStartView?.next) write(`Next: ${firstStartView.next}\n`);
      for (const line of status.leftoverLines || []) write(`${line}\n`);
      for (const line of (status.space && status.space.lines) || []) write(`${line}\n`);
      for (const line of (status.market && status.market.lines) || []) write(`${line}\n`);
    }
    return status.unfinished ? 1 : 0;
  }

  if (args.command === "prune") {
    if (!args.unfinished) {
      printRefusals(write, [backup.refusal("PRUNE_WHAT", "Old automatic backups are pruned by themselves (2 before-update and 2 before-undo/restore are kept).",
        "To remove unfinished backup folders, run 'node tools/lu-update.js prune --unfinished'.")]);
      return 2;
    }
    const interactive = io.interactive !== undefined ? io.interactive : Boolean(process.stdin.isTTY);
    const result = await backup.pruneUnfinished(args.install, {
      yes: args.yes,
      confirm: async (lines) => {
        for (const line of lines) write(`${line}\n`);
        if (!interactive) {
          write("No terminal to ask; run again with --yes to remove them.\n");
          return false;
        }
        const answer = await (io.ask || ask)("Remove these folders? (y/n) ");
        return /^y(es)?$/i.test(String(answer).trim());
      },
    });
    if (!result.ok && result.refusals && result.refusals.length) {
      printRefusals(write, result.refusals);
      return 2;
    }
    for (const line of result.lines) write(`${line}\n`);
    return result.ok ? 0 : 1;
  }

  if (args.command === "recover") {
    // P5's recover finishes update and undo-update runs and hands a cut-off restore to P3.
    const result = await update.recover(args.install, { deps: io.updateDeps, restoreDeps: io.deps });
    if (args.json) {
      write(`${JSON.stringify(result)}\n`);
      return result.ok ? 0 : result.refusals[0].nothingChanged === false ? 1 : 2;
    }
    if (!result.ok) {
      printRefusals(write, result.refusals);
      return result.refusals[0].nothingChanged === false ? 1 : 2;
    }
    if (result.op === "update" || result.op === "undo-update") {
      const what = {
        "update:rolled-back": "The cut-off update was undone: every file is back as it was before it.",
        "update:finished": "The cut-off update had already finished its work. It is complete now.",
        "undo-update:finished": "The cut-off undo-update is finished: program files and modules are back as before the update.",
      }[`${result.op}:${result.action}`];
      write(`${what || `Recovered (${result.op}: ${result.action}).`}\n`);
      for (const line of result.lines || []) write(`${line}\n`);
      for (const w of result.warnings) write(`Warning: ${w}\n`);
      return 0;
    }
    const said = {
      none: "Nothing to finish: no restore or update was cut off.",
      "cleaned-up": "The cut-off restore had not changed any data yet. Its leftovers are removed.",
      "rolled-back": "The cut-off restore was undone: every file is back as it was before it.",
      finished: "The cut-off restore had already put every file in place. It is finished now.",
    };
    write(`${said[result.action]}\n`);
    for (const line of backup.removalLines(result.pruned)) write(`${line}\n`);
    for (const line of result.lines || []) write(`${line}\n`);
    for (const w of result.warnings) write(`Warning: ${w}\n`);
    return 0;
  }

  if (args.command === "moon-pack") {
    // #514: what stock Setup does for a missing pack, for an install this tool did not update.
    const need = moonPack.needsPack(args.install);
    if (!need.needed) {
      if (need.reason === "present") {
        write(`Moon composition pack kept: ${moonPack.PACK_REL} is already there.\n`);
        return 0;
      }
      write(`The moon composition pack cannot be made: ${moonPack.reasonText(need.reason)}.\nNothing was changed.\n`);
      return 2;
    }
    write("Making the moon composition pack with EveJS's generator (about 100 MB, a few minutes) ...\n");
    const made = moonPack.generatePack(args.install, { run: io.moonDeps && io.moonDeps.run });
    if (made.generated) {
      write(`Moon composition pack made: ${moonPack.PACK_REL}. Moon probes, refineries and the Metenox see moon ores from the next start.\n`);
      return 0;
    }
    write(`The moon composition pack could not be made: ${moonPack.reasonText(made.reason)}${made.output ? `: ${made.output}` : ""}.\n`);
    return 1;
  }
  write(`Unknown command: ${args.command}\n${USAGE}`);
  return 2;
}

function ask(question) {
  const readline = require("node:readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => {
    rl.close();
    resolve(answer);
  }));
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  }, (error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main };
