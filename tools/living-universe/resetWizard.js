"use strict";

// The guided NPC reset, in Node rather than in cmd.
//
// This is the part of the workflow that used to live in ResetNPCWorld.bat:
// roughly 230 lines of decisions, none of them tested, all of them Windows-only.
// AGENTS.md asks for new tooling in Node "so it stays that way"; a .bat is not
// PowerShell so it was not literally in breach, but it was the same failure
// mode, and the rules below are not the kind that should only exist somewhere
// nothing can run them.
//
// THE ORDERING RULE, WHICH IS THE WHOLE POINT
//
// Crews are settled BEFORE the backup is taken, deliberately. Settling moves
// ISK and cargo, and even the preview boots the game store, which flushes its
// cache to disk on the way out -- so a backup taken first is older than the save
// file by the time the checks run, and the run dies on BACKUP_STALE holding a
// backup it made itself thirty seconds earlier. Backing up last makes that
// unreachable rather than merely unlikely.
//
// That constraint existed only as a comment in a batch file. Here it is
// `RESET_STEPS` plus `assertStepOrdering`, which the wizard runs on itself
// before it prompts for anything, so reordering the steps fails immediately and
// loudly instead of failing four steps in on somebody's real world.
//
// WHAT IS NOT HERE
//
// The gates. `execute` still requires a stopped server and a typed activation
// phrase, checked by livingWorldReset's own preflight against the world itself.
// The wizard asks for the phrase because somebody has to type it, but it does
// not decide whether it was right -- it passes what was typed and lets preflight
// refuse. Moving the prompts does not move the gates.

const path = require("path");

const {
  WORLD_FILE_REFUSALS,
  validWorldFile,
} = require(path.join(__dirname, "./worldFilePolicy"));

const ACTIVATION_PHRASE = "retire the npc world";

// How the operator answered the backup question. `skip` is the branch that
// passes --no-backup, which is what downgrades livingWorldReset's hardest gate
// to a warning -- so "no backup" is a choice made once, here, deliberately,
// rather than a refusal sprung at the end of four steps.
const BACKUP_CHOICES = Object.freeze({
  MAKE: "make",
  EXISTING: "existing",
  SKIP: "skip",
});

// The four steps, in the order they must run. `settlesWorld` marks a step that
// writes to the world or boots the game store; `needsFreshBackup` marks the one
// whose input goes stale when an earlier step does that. The ordering rule is
// then checkable rather than remembered.
const RESET_STEPS = Object.freeze([
  Object.freeze({
    id: "inventory",
    title: "here is what would be deleted",
    settlesWorld: false,
    needsFreshBackup: false,
  }),
  Object.freeze({
    id: "settle",
    title: "hired crews. Here is what you would get back",
    // Settling moves ISK and cargo, and even the dry run boots the game store.
    settlesWorld: true,
    needsFreshBackup: false,
  }),
  Object.freeze({
    id: "backup",
    title: "a backup, in case you want this world back",
    settlesWorld: false,
    needsFreshBackup: true,
  }),
  Object.freeze({
    id: "preflight",
    title: "safety checks",
    settlesWorld: false,
    needsFreshBackup: true,
  }),
]);

/**
 * The constraint the batch file could only state in a comment.
 *
 * Every step that disturbs the world must come before every step whose input is
 * a backup of it. Throws rather than returns, because a wizard that has this
 * wrong should not get as far as asking somebody a question.
 */
function assertStepOrdering(steps = RESET_STEPS) {
  const lastDisturbance = steps.reduce(
    (last, step, index) => (step.settlesWorld ? index : last),
    -1,
  );
  const firstBackupDependant = steps.findIndex((step) => step.needsFreshBackup);
  if (firstBackupDependant === -1 || lastDisturbance === -1) {
    return steps;
  }
  if (lastDisturbance > firstBackupDependant) {
    throw new Error(
      "reset steps out of order: " +
        `${steps[lastDisturbance].id} disturbs the world but runs after ` +
        `${steps[firstBackupDependant].id}, which needs a backup that is still ` +
        "fresh. A backup taken before the world is settled fails BACKUP_STALE.",
    );
  }
  return steps;
}

/**
 * Build the wizard.
 *
 * Everything that touches the outside world arrives as a dependency, so a test
 * drives the whole flow with scripted answers and reads back what it would have
 * run -- which is what none of this had before.
 *
 *   prompt.choose(question, choices)  -> one of `choices`
 *   prompt.text(question)             -> what was typed
 *   prompt.confirm(question)          -> boolean
 *   out(line)                         -> prints one line
 *   run(command, args)                -> exit code, 0 for success
 */
function createResetWizard(deps) {
  const { prompt, out, run, context } = deps;
  const {
    databasePath,
    backupDir,
    repoRoot,
    scope = "population",
    mode = "execute",
  } = context;

  const steps = assertStepOrdering(RESET_STEPS);

  // Every decision the wizard made, in order, so a test can assert the sequence
  // rather than scraping it back off the console.
  const journal = [];
  const record = (event, detail = {}) => {
    journal.push({ event, ...detail });
    return detail;
  };

  const say = (line = "") => out(line);

  async function runReset(command, args = []) {
    record("run", { command, args });
    return run(command, [...args, "--database", databasePath]);
  }

  // Three answers, because there are three real situations: let the tool take
  // one (the common case, and the one that cannot be got wrong), point at a file
  // you already have, or go without.
  async function askBackup() {
    say();
    say("  A backup is a copy of your save file. If the reset goes wrong, or");
    say("  you just miss the old world, 'Put a backup back' restores it.");
    say();
    say("  [1] Make one for me now (recommended - saved to lu-backups)");
    say("  [2] I already have a backup file");
    say("  [3] Skip it - I do not need this world back");
    say();
    const choice = await prompt.choose("  Pick a number: ", ["1", "2", "3"]);

    if (choice === "3") {
      say();
      say("  No backup. If this goes wrong, it cannot be undone.");
      if (!(await prompt.confirm("  Carry on anyway? [Y/N]: "))) {
        record("cancelled", { at: "backup" });
        return { ok: false, cancelled: true };
      }
      record("backup", { choice: BACKUP_CHOICES.SKIP });
      return { ok: true, choice: BACKUP_CHOICES.SKIP, flags: ["--no-backup"] };
    }

    if (choice === "1") {
      if ((await runReset("backup", ["--into", backupDir])) !== 0) {
        say();
        say("  [STOPPED] The backup could not be made, so nothing else was done.");
        record("failed", { at: "backup" });
        return { ok: false };
      }
      // Asked for rather than parsed off the screen, so colours and progress
      // lines above it cannot break this.
      const made = await deps.latestBackupPath(backupDir);
      if (!made) {
        say();
        say("  [STOPPED] The backup was made but could not be found again.");
        record("failed", { at: "backup-missing" });
        return { ok: false };
      }
      record("backup", { choice: BACKUP_CHOICES.MAKE, path: made });
      return { ok: true, choice: BACKUP_CHOICES.MAKE, flags: ["--backup", made] };
    }

    const typed = await prompt.text("  Full path to the backup file (no quotes): ");
    const verdict = validWorldFile(typed, { databasePath, backupDir, repoRoot });
    if (!verdict.ok) {
      say();
      say(`  [STOPPED] ${verdict.message}`);
      record("refused", { at: "backup", code: verdict.code });
      return { ok: false, code: verdict.code };
    }
    record("backup", { choice: BACKUP_CHOICES.EXISTING, path: verdict.path });
    return { ok: true, choice: BACKUP_CHOICES.EXISTING, flags: ["--backup", verdict.path] };
  }

  async function runWizard() {
    // The confirmation the CLI does not have. Wiping the economy throws away
    // what the NPC factories and traders have done, which is not what somebody
    // picking "reset the NPCs" is asking for, so it is asked about separately.
    if (scope === "economy") {
      say();
      say("  HEADS UP: this also throws away everything the NPC factories and");
      say("  traders have done so far. Their production history is gone.");
      if (!(await prompt.confirm("  Still want the economy wiped too? [Y/N]: "))) {
        record("cancelled", { at: "economy-scope" });
        return 1;
      }
    }

    say();
    say("  Close the game server and market server windows first.");
    if (!(await prompt.confirm("  Are they both closed? [Y/N]: "))) {
      say("  [CANCELLED] Nothing was changed.");
      record("cancelled", { at: "server-stopped" });
      return 1;
    }

    const total = steps.length;
    const stepNumber = (id) => steps.findIndex((step) => step.id === id) + 1;

    say();
    say(`  Step ${stepNumber("inventory")} of ${total}: ${steps[0].title}.`);
    if ((await runReset("inventory", ["--scope", scope])) !== 0) {
      record("failed", { at: "inventory" });
      return 1;
    }

    // Before the backup. See the ordering rule at the top of this file.
    say();
    say(`  Step ${stepNumber("settle")} of ${total}: ${steps[1].title}.`);
    if ((await runReset("settle", ["--dry-run"])) !== 0) {
      record("failed", { at: "settle-dry-run" });
      return 1;
    }
    if (await prompt.confirm("  Pay your crews off now? [Y/N]: ")) {
      if ((await runReset("settle")) !== 0) {
        record("failed", { at: "settle" });
        return 1;
      }
    } else {
      record("skipped", { step: "settle" });
    }

    say();
    say(`  Step ${stepNumber("backup")} of ${total}: ${steps[2].title}.`);
    const backup = await askBackup();
    if (!backup.ok) return 1;

    say();
    say(`  Step ${stepNumber("preflight")} of ${total}: ${steps[3].title}.`);
    const preflight = await runReset("preflight", [
      "--scope", scope,
      ...backup.flags,
      "--activate", ACTIVATION_PHRASE,
    ]);
    if (preflight !== 0) {
      record("failed", { at: "preflight" });
      return 1;
    }

    if (mode === "preflight") {
      say("  All checks passed. Nothing was changed.");
      record("finished", { mode: "preflight" });
      return 0;
    }

    say();
    say("  Last chance. The next step deletes the NPCs for good. Your");
    say("  characters, corporations, wallets, market orders, industry jobs");
    say("  and hangars stay exactly as they are. You will need to hire any");
    say("  crew again afterwards.");
    say();
    const typed = await prompt.text(`  Type this to go ahead: ${ACTIVATION_PHRASE} : `);
    // Compared here only so the operator gets a civil message instead of a
    // preflight blocker; `execute` checks it again against the world, and that
    // check is the one that counts.
    if (String(typed || "").trim() !== ACTIVATION_PHRASE) {
      say();
      say("  [CANCELLED] That did not match, so nothing was deleted.");
      record("cancelled", { at: "activation" });
      return 1;
    }

    say();
    const executed = await runReset("execute", [
      "--scope", scope,
      ...backup.flags,
      "--activate", typed.trim(),
    ]);
    if (executed !== 0) {
      record("failed", { at: "execute" });
      return 1;
    }
    say("  All done. Start the server and the game will create new NPCs.");
    record("finished", { mode: "execute" });
    return 0;
  }

  return Object.freeze({
    steps,
    journal,
    run: runWizard,
    askBackup,
  });
}

// ── The menu ───────────────────────────────────────────────────────────────
//
// The eight choices the .bat used to draw, as data. They moved for the same
// reason the steps did: menu item 5 is the only route to a scope=economy run,
// and which menu item maps to which scope and mode was a `goto` nobody could
// test. Leaving the menu in cmd would have left that mapping there too.
const MENU_ITEMS = Object.freeze([
  Object.freeze({ key: "1", label: "Show me what would be deleted (changes nothing)", action: "inventory" }),
  Object.freeze({ key: "2", label: "Pay off my hired crews only", action: "settle" }),
  Object.freeze({ key: "3", label: "Check whether a reset would work (changes nothing)", action: "wizard", scope: "population", mode: "preflight" }),
  Object.freeze({ key: "4", label: "Reset the NPCs", action: "wizard", scope: "population", mode: "execute" }),
  Object.freeze({ key: "5", label: "Reset the NPCs and wipe the NPC economy too", action: "wizard", scope: "economy", mode: "execute" }),
  Object.freeze({ key: "6", label: "Make a backup now", action: "backup" }),
  Object.freeze({ key: "7", label: "List my backups", action: "backups" }),
  Object.freeze({ key: "8", label: "Put a backup back", action: "restore" }),
  Object.freeze({ key: "Q", label: "Quit", action: "quit" }),
]);

/**
 * The menu loop. Returns the process exit code once the operator quits.
 *
 * `runWizard` is passed in rather than built here so a test can drive the menu
 * without driving a whole reset, and so the menu cannot accidentally become a
 * second place that knows the step ordering.
 */
function createResetMenu(deps) {
  const { prompt, out, run, context, runWizard, latestBackupPath } = deps;
  const say = (line = "") => out(line);
  const chosen = [];

  // Asked before anything that writes, exactly as the .bat's :CHECK_STOPPED
  // was. It is a courtesy rather than a gate -- the commands check the
  // persistence lease themselves and refuse regardless of the answer -- but it
  // is the difference between being asked and being told off.
  async function serversClosed() {
    say();
    say("  Close the game server and market server windows first.");
    if (await prompt.confirm("  Are they both closed? [Y/N]: ")) return true;
    say("  [CANCELLED] Nothing was changed.");
    return false;
  }

  // Restoring throws away the world being played, so it names the file it is
  // about to put back rather than saying "the newest" and leaving the operator
  // to hope. The safety copy is what makes it undoable, and is said out loud
  // for the same reason.
  async function restoreFlow() {
    await run("backups", ["--into", context.backupDir]);
    const newest = await latestBackupPath(context.backupDir);
    if (!newest) {
      say();
      say("  There is nothing to put back yet. Make a backup first - option 6.");
      return 0;
    }
    if (!(await serversClosed())) return 0;

    say();
    say("  This throws away the world you are playing now and puts the");
    say("  newest backup back in its place:");
    say(`    ${newest}`);
    say();
    say("  A copy of the current world is saved first, so this is undoable.");
    say("  To put back an older one instead, quit and run:");
    say("    node tools/living-universe/reset-npc-world.js restore --from the-file --yes");
    say();
    if (!(await prompt.confirm("  Put this backup back? [Y/N]: "))) return 0;

    // --yes because the operator has just said yes. Without it `restore`
    // prompts again and, driven from here, changes nothing at all.
    return run("restore", ["--into", context.backupDir, "--from", newest, "--yes"]);
  }

  async function once() {
    say();
    say("  ============================================================");
    say("    EVEJS - Start the NPCs over");
    say("  ============================================================");
    say();
    say(`  Save file: ${context.databasePath}`);
    say(`  Backups:   ${context.backupDir}`);
    say();
    say("  This deletes the game's computer-controlled pilots so the game");
    say("  can create a fresh set. Your characters, ships, items, ISK and");
    say("  market orders are kept.");
    say();
    say("  Close the game server and market server windows before you start.");
    say("  Any crew you have hired will be paid off and sent home.");
    say();
    for (const item of MENU_ITEMS) {
      say(`  [${item.key}] ${item.label}`);
    }
    say();

    const key = await prompt.choose("  Pick a number: ", MENU_ITEMS.map((item) => item.key));
    const item = MENU_ITEMS.find((entry) => entry.key.toLowerCase() === String(key).toLowerCase());
    chosen.push(item.key);

    switch (item.action) {
      case "quit":
        say();
        say("  Nothing was changed.");
        return { done: true, code: 0 };
      case "wizard":
        return { done: false, code: await runWizard({ scope: item.scope, mode: item.mode }) };
      case "inventory":
        return { done: false, code: await run("inventory", ["--scope", "population"]) };
      case "settle": {
        if (!(await serversClosed())) return { done: false, code: 0 };
        say();
        say("  First, a preview. Nothing is changed yet.");
        if ((await run("settle", ["--dry-run"])) !== 0) return { done: false, code: 1 };
        say();
        if (!(await prompt.confirm("  Do this for real now? [Y/N]: "))) {
          return { done: false, code: 0 };
        }
        return { done: false, code: await run("settle") };
      }
      case "backup":
        return { done: false, code: await run("backup", ["--into", context.backupDir]) };
      case "backups":
        return { done: false, code: await run("backups", ["--into", context.backupDir]) };
      case "restore":
        return { done: false, code: await restoreFlow() };
      default:
        return { done: true, code: 2 };
    }
  }

  return Object.freeze({
    items: MENU_ITEMS,
    chosen,
    once,
    async run() {
      for (;;) {
        const result = await once();
        if (result.done) return result.code;
      }
    },
  });
}

module.exports = {
  ACTIVATION_PHRASE,
  BACKUP_CHOICES,
  MENU_ITEMS,
  RESET_STEPS,
  WORLD_FILE_REFUSALS,
  assertStepOrdering,
  createResetMenu,
  createResetWizard,
};
