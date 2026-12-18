"use strict";

// The guided reset workflow, which until now was 230 lines of untested cmd.
//
// The rules below all existed before this file did. They existed in
// ResetNPCWorld.bat, where nothing could run them, only Windows could run them
// at all, and the most important of them -- settle before backup -- was a
// comment above a `goto`. The point of these tests is not that the wizard
// prints the right words. It is that the two rules with real consequences are
// now enforced rather than remembered:
//
//   * the step ordering, because a backup taken before the crews are settled
//     is stale against its own run and dies on BACKUP_STALE;
//   * the backup policy, because one of its three branches is what passes
//     --no-backup, and --no-backup is what downgrades livingWorldReset's
//     hardest gate to a warning.
//
// Nothing here touches a real world. The wizard takes its steps as a
// dependency, so these drive it with scripted answers and read back what it
// would have run.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  ACTIVATION_PHRASE,
  BACKUP_CHOICES,
  MENU_ITEMS,
  RESET_STEPS,
  assertStepOrdering,
  createResetMenu,
  createResetWizard,
} = require(path.join(repoRoot, "tools/living-universe/resetWizard"));
const {
  WORLD_FILE_REFUSALS,
  validWorldFile,
} = require(path.join(repoRoot, "tools/living-universe/worldFilePolicy"));

// A scripted operator. Answers are consumed in order; running out throws and
// names the question, so a wizard that grew a prompt fails the test that covers
// the flow rather than hanging or silently reading "".
function operator(answers) {
  const queue = [...answers];
  const asked = [];
  const take = (question) => {
    asked.push(question.trim());
    if (!queue.length) {
      throw new Error(`the wizard asked more than the script answered: ${question.trim()}`);
    }
    return queue.shift();
  };
  return {
    asked,
    remaining: () => queue.length,
    text: async (question) => String(take(question)),
    choose: async (question) => String(take(question)),
    confirm: async (question) => take(question) === true,
  };
}

function wizardWith(answers, context = {}, runResult = () => 0) {
  const ran = [];
  const printed = [];
  const wizard = createResetWizard({
    prompt: operator(answers),
    out: (line) => printed.push(String(line == null ? "" : line)),
    run: async (command, args) => {
      ran.push({ command, args });
      return runResult(command, args);
    },
    latestBackupPath: async () => context.latestBackupPath || "C:/lu-backups/world-2026-01-01_120000.sqlite",
    context: {
      databasePath: "C:/game/_local/gameStore/gamestore.sqlite",
      backupDir: "C:/game/lu-backups",
      repoRoot: "C:/game",
      scope: "population",
      mode: "execute",
      ...context,
    },
  });
  return { wizard, ran, printed, commands: () => ran.map((entry) => entry.command) };
}

// ── The ordering rule ──────────────────────────────────────────────────────

test("the crews are settled before the backup is taken", () => {
  // The constraint that existed only as a comment in a .bat. Settling moves ISK
  // and cargo and boots the game store, which flushes to disk on the way out --
  // so a backup taken first is older than the save file by the time the checks
  // run, and the run dies on BACKUP_STALE holding a backup it made itself.
  const ids = RESET_STEPS.map((step) => step.id);
  assert.ok(ids.indexOf("settle") < ids.indexOf("backup"));
  assert.ok(ids.indexOf("backup") < ids.indexOf("preflight"));
});

test("reordering the steps is refused, with the reason", () => {
  // The rule is checkable rather than merely written down. Swapping the two
  // steps is exactly the edit somebody makes when "back up first" sounds like
  // the safer order, which is why it fails loudly.
  const settle = RESET_STEPS.find((step) => step.id === "settle");
  const backup = RESET_STEPS.find((step) => step.id === "backup");
  assert.throws(
    () => assertStepOrdering([backup, settle]),
    /out of order|BACKUP_STALE/,
  );
  // And the order it ships in passes.
  assert.doesNotThrow(() => assertStepOrdering(RESET_STEPS));
});

test("the wizard checks its own ordering before it asks anything", async () => {
  // Built, not run. If the ordering assertion had been left until the steps
  // execute, a bad order would be discovered partway through somebody's world.
  const { wizard } = wizardWith([]);
  assert.deepEqual(
    wizard.steps.map((step) => step.id),
    ["inventory", "settle", "backup", "preflight"],
  );
});

test("a full run settles before it backs up, in the commands it actually issues", async () => {
  const { wizard, commands } = wizardWith([
    true,              // servers closed?
    true,              // pay crews off now?
    "1",               // backup: make one for me
    ACTIVATION_PHRASE, // the typed phrase
  ]);
  assert.equal(await wizard.run(), 0);

  const issued = commands();
  assert.deepEqual(issued, [
    "inventory", "settle", "settle", "backup", "preflight", "execute",
  ]);
  // The ordering rule, asserted against what was run rather than what was
  // declared -- the declaration and the control flow could disagree.
  assert.ok(issued.lastIndexOf("settle") < issued.indexOf("backup"));
});

test("declining to settle still keeps the backup after the dry run", async () => {
  // The dry run boots the game store too, so the ordering matters even when the
  // operator says no to the settlement itself.
  const { wizard, ran } = wizardWith([
    true,   // servers closed?
    false,  // pay crews off now? -- no
    "1",    // backup: make one for me
    ACTIVATION_PHRASE,
  ]);
  assert.equal(await wizard.run(), 0);

  const settles = ran.filter((entry) => entry.command === "settle");
  assert.equal(settles.length, 1);
  assert.deepEqual(settles[0].args.slice(0, 1), ["--dry-run"]);
  assert.ok(
    ran.findIndex((entry) => entry.command === "settle") <
      ran.findIndex((entry) => entry.command === "backup"),
  );
});

// ── The backup policy ──────────────────────────────────────────────────────

test("skipping the backup is what passes --no-backup, and it is confirmed twice", async () => {
  // The branch that downgrades the reset's hardest gate to a warning. It is the
  // only route to --no-backup, and it takes a second yes, so "no backup" is a
  // decision rather than a mis-keyed menu choice.
  const { wizard, ran } = wizardWith([
    true,   // servers closed?
    true,   // pay crews off
    "3",    // backup: skip it
    true,   // carry on anyway?
    ACTIVATION_PHRASE,
  ]);
  assert.equal(await wizard.run(), 0);

  const execute = ran.find((entry) => entry.command === "execute");
  assert.ok(execute.args.includes("--no-backup"));
  assert.ok(!execute.args.includes("--backup"));
  assert.equal(
    wizard.journal.find((entry) => entry.event === "backup").choice,
    BACKUP_CHOICES.SKIP,
  );
});

test("declining the second confirmation stops the run without a --no-backup anywhere", async () => {
  const { wizard, commands } = wizardWith([
    true,   // servers closed?
    true,   // pay crews off
    "3",    // backup: skip it
    false,  // carry on anyway? -- no
  ]);
  assert.equal(await wizard.run(), 1);
  assert.ok(!commands().includes("preflight"));
  assert.ok(!commands().includes("execute"));
});

test("a backup the tool takes is found again by asking, not by reading the screen", async () => {
  const madePath = "C:/game/lu-backups/world-2026-02-02_030405.sqlite";
  const { wizard, ran } = wizardWith(
    [true, true, "1", ACTIVATION_PHRASE],
    { latestBackupPath: madePath },
  );
  assert.equal(await wizard.run(), 0);

  const execute = ran.find((entry) => entry.command === "execute");
  assert.deepEqual(
    execute.args.slice(execute.args.indexOf("--backup"), execute.args.indexOf("--backup") + 2),
    ["--backup", madePath],
  );
});

test("a backup that cannot be made stops the run rather than proceeding unprotected", async () => {
  const { wizard, commands } = wizardWith(
    [true, true, "1"],
    {},
    (command) => (command === "backup" ? 1 : 0),
  );
  assert.equal(await wizard.run(), 1);
  assert.ok(!commands().includes("execute"));
});

// ── The path policy, which was findstr in a .bat ───────────────────────────

test("the live save file is not accepted as a backup of itself", () => {
  const databasePath = path.join(os.tmpdir(), "lu-policy-world.sqlite");
  const verdict = validWorldFile(databasePath, { databasePath });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, WORLD_FILE_REFUSALS.IS_LIVE_WORLD);
});

test("a folder, a missing file and an empty answer each get their own refusal", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lu-policy-"));
  try {
    assert.equal(
      validWorldFile(scratch, { databasePath: path.join(scratch, "world.sqlite") }).code,
      WORLD_FILE_REFUSALS.IS_DIRECTORY,
    );
    assert.equal(
      validWorldFile(path.join(scratch, "nope.sqlite"), {}).code,
      WORLD_FILE_REFUSALS.MISSING,
    );
    // Pressing Enter and piping an empty line arrive differently and mean the
    // same thing.
    assert.equal(validWorldFile("", {}).code, WORLD_FILE_REFUSALS.NOT_GIVEN);
    assert.equal(validWorldFile(null, {}).code, WORLD_FILE_REFUSALS.NOT_GIVEN);
    assert.equal(validWorldFile("   ", {}).code, WORLD_FILE_REFUSALS.NOT_GIVEN);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("a backup inside the game folder is refused unless it is in lu-backups", () => {
  // Updating or rebuilding the game would take the backup with it. lu-backups
  // is the one place inside the tree that git is told to leave alone.
  const treeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lu-tree-"));
  try {
    const backupDir = path.join(treeRoot, "lu-backups");
    fs.mkdirSync(backupDir, { recursive: true });
    const inside = path.join(treeRoot, "stray-backup.sqlite");
    const allowed = path.join(backupDir, "world-2026-01-01_120000.sqlite");
    fs.writeFileSync(inside, "x");
    fs.writeFileSync(allowed, "x");

    const context = {
      repoRoot: treeRoot,
      backupDir,
      databasePath: path.join(treeRoot, "_local/gameStore/gamestore.sqlite"),
    };
    assert.equal(validWorldFile(inside, context).code, WORLD_FILE_REFUSALS.INSIDE_TREE);
    assert.equal(validWorldFile(allowed, context).ok, true);

    // Outside the tree entirely is the operator's business, not the tool's.
    const outside = path.join(os.tmpdir(), `lu-outside-${process.pid}.sqlite`);
    fs.writeFileSync(outside, "x");
    try {
      assert.equal(validWorldFile(outside, context).ok, true);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  } finally {
    fs.rmSync(treeRoot, { recursive: true, force: true });
  }
});

test("an existing backup that passes the policy is what the run is protected by", async () => {
  const treeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lu-tree-"));
  try {
    const backupDir = path.join(treeRoot, "lu-backups");
    fs.mkdirSync(backupDir, { recursive: true });
    const chosen = path.join(backupDir, "world-2026-01-01_120000.sqlite");
    fs.writeFileSync(chosen, "x");

    const { wizard, ran } = wizardWith(
      [true, true, "2", chosen, ACTIVATION_PHRASE],
      {
        repoRoot: treeRoot,
        backupDir,
        databasePath: path.join(treeRoot, "_local/gameStore/gamestore.sqlite"),
      },
    );
    assert.equal(await wizard.run(), 0);
    const execute = ran.find((entry) => entry.command === "execute");
    assert.ok(execute.args.includes("--backup"));
    assert.ok(execute.args.includes(path.resolve(chosen)));
  } finally {
    fs.rmSync(treeRoot, { recursive: true, force: true });
  }
});

// ── The gates the wizard must not weaken ───────────────────────────────────

test("a mistyped activation phrase deletes nothing", async () => {
  const { wizard, commands } = wizardWith([
    true, true, "1",
    "retire the NPC world please",
  ]);
  assert.equal(await wizard.run(), 1);
  assert.ok(!commands().includes("execute"));
});

test("preflight mode stops after the checks and never reaches execute", async () => {
  // Menu item 3: "check whether a reset would work". It runs the same four
  // steps and then stops, so what it checks is what a real run would do.
  const { wizard, commands } = wizardWith(
    [true, true, "1"],
    { mode: "preflight" },
  );
  assert.equal(await wizard.run(), 0);
  assert.ok(commands().includes("preflight"));
  assert.ok(!commands().includes("execute"));
});

test("saying the servers are not closed stops before anything runs", async () => {
  const { wizard, ran } = wizardWith([false]);
  assert.equal(await wizard.run(), 1);
  assert.deepEqual(ran, []);
});

test("wiping the economy is confirmed separately from resetting the NPCs", async () => {
  // Menu item 5 carries a confirmation the CLI does not have, because throwing
  // away the NPC factories' production history is not what somebody picking
  // "reset the NPCs" is asking for.
  const declined = wizardWith([false], { scope: "economy" });
  assert.equal(await declined.wizard.run(), 1);
  assert.deepEqual(declined.ran, []);

  const accepted = wizardWith(
    [true, true, true, "1", ACTIVATION_PHRASE],
    { scope: "economy" },
  );
  assert.equal(await accepted.wizard.run(), 0);
  const execute = accepted.ran.find((entry) => entry.command === "execute");
  assert.deepEqual(
    execute.args.slice(execute.args.indexOf("--scope"), execute.args.indexOf("--scope") + 2),
    ["--scope", "economy"],
  );
});

// ── The menu, which was eight `goto`s ──────────────────────────────────────

function menuWith(answers, context = {}) {
  const ran = [];
  const printed = [];
  const wizardRuns = [];
  const { latestBackupPath = "C:/game/lu-backups/world-2026-01-01_120000.sqlite", ...rest } = context;
  const menu = createResetMenu({
    prompt: operator(answers),
    out: (line) => printed.push(String(line == null ? "" : line)),
    run: async (command, args = []) => {
      ran.push({ command, args });
      return 0;
    },
    latestBackupPath: async () => latestBackupPath,
    runWizard: async (overrides) => {
      wizardRuns.push(overrides);
      return 0;
    },
    context: {
      databasePath: "C:/game/_local/gameStore/gamestore.sqlite",
      backupDir: "C:/game/lu-backups",
      repoRoot: "C:/game",
      ...rest,
    },
  });
  return { menu, ran, printed, wizardRuns };
}

test("only menu item 5 asks for an economy-scope reset", async () => {
  // The mapping that used to be `if errorlevel 5 set EVEJS_RESET_SCOPE=economy`.
  // Wiping the NPC economy is one keypress away from not wiping it, so which
  // key that is deserves a test.
  const economyItems = MENU_ITEMS.filter((item) => item.scope === "economy");
  assert.deepEqual(economyItems.map((item) => item.key), ["5"]);

  const { menu, wizardRuns } = menuWith(["5", "Q"]);
  assert.equal(await menu.run(), 0);
  assert.deepEqual(wizardRuns, [{ scope: "economy", mode: "execute" }]);
});

test("the check-only item cannot delete anything", async () => {
  // Menu item 3 is advertised as "changes nothing", and the thing that makes
  // that true is mode=preflight rather than the label.
  const { menu, wizardRuns } = menuWith(["3", "Q"]);
  assert.equal(await menu.run(), 0);
  assert.deepEqual(wizardRuns, [{ scope: "population", mode: "preflight" }]);

  const check = MENU_ITEMS.find((item) => item.key === "3");
  assert.equal(check.mode, "preflight");
  assert.ok(/changes nothing/i.test(check.label));
});

test("the menu loops until quit, and quitting changes nothing", async () => {
  const { menu, ran, wizardRuns } = menuWith(["7", "6", "Q"]);
  assert.equal(await menu.run(), 0);
  assert.deepEqual(ran.map((entry) => entry.command), ["backups", "backup"]);
  assert.deepEqual(wizardRuns, []);
  assert.deepEqual(menu.chosen, ["7", "6", "Q"]);
});

test("paying off crews from the menu shows the dry run before doing it for real", async () => {
  // servers closed? -> yes; then the preview; then do it for real? -> yes
  const { menu, ran } = menuWith(["2", true, true, "Q"]);
  assert.equal(await menu.run(), 0);
  assert.deepEqual(ran.map((entry) => entry.command), ["settle", "settle"]);
  assert.deepEqual(ran[0].args, ["--dry-run"]);

  const declined = menuWith(["2", true, false, "Q"]);
  assert.equal(await declined.menu.run(), 0);
  assert.deepEqual(declined.ran.map((entry) => entry.command), ["settle"]);
});

test("settling from the menu asks about the servers before it reads anything", async () => {
  const { menu, ran } = menuWith(["2", false, "Q"]);
  assert.equal(await menu.run(), 0);
  assert.deepEqual(ran, []);
});

test("putting a backup back needs --yes, or it changes nothing", async () => {
  // `restore` without --yes is a no-op by design. Driven from a menu that has
  // just asked "put this backup back?", forgetting it means the operator says
  // yes and nothing happens -- which is exactly what the .bat got right.
  const newest = "C:/game/lu-backups/world-2026-03-03_040506.sqlite";
  const { menu, ran } = menuWith(["8", true, true, "Q"], { latestBackupPath: newest });
  assert.equal(await menu.run(), 0);

  assert.deepEqual(ran.map((entry) => entry.command), ["backups", "restore"]);
  const restore = ran.find((entry) => entry.command === "restore");
  assert.ok(restore.args.includes("--yes"));
  // Named, not left to "the newest" -- the list it showed and the file it
  // restores have to be the same one.
  assert.ok(restore.args.includes(newest));
});

test("a restore is declinable at the last prompt, and refuses with nothing to restore", async () => {
  const declined = menuWith(["8", true, false, "Q"]);
  assert.equal(await declined.menu.run(), 0);
  assert.deepEqual(declined.ran.map((entry) => entry.command), ["backups"]);

  // Nothing to put back: it says so and offers option 6, rather than failing
  // inside `restore`.
  const empty = menuWith(["8", "Q"], { latestBackupPath: null });
  assert.equal(await empty.menu.run(), 0);
  assert.deepEqual(empty.ran.map((entry) => entry.command), ["backups"]);
  assert.ok(empty.printed.some((line) => /nothing to put back/i.test(line)));
});

test("the restore names the file it is about to overwrite the world with", async () => {
  const newest = "C:/game/lu-backups/world-2026-03-03_040506.sqlite";
  const { menu, printed } = menuWith(["8", true, true, "Q"], { latestBackupPath: newest });
  await menu.run();
  assert.ok(printed.some((line) => line.includes(newest)));
  assert.ok(printed.some((line) => /undoable/i.test(line)));
});

test("every menu item has a key, a label and something it does", () => {
  const keys = MENU_ITEMS.map((item) => item.key);
  assert.equal(new Set(keys).size, keys.length, "two menu items share a key");
  for (const item of MENU_ITEMS) {
    assert.ok(item.label, `${item.key} has no label`);
    assert.ok(item.action, `${item.key} does nothing`);
  }
});

test("every step is run against the database the wizard was pointed at", async () => {
  // The .bat appended --database to every call from one place. So does this,
  // and a step that forgot it would silently act on the default world.
  const databasePath = "C:/elsewhere/gamestore.sqlite";
  const { wizard, ran } = wizardWith(
    [true, true, "1", ACTIVATION_PHRASE],
    { databasePath },
  );
  assert.equal(await wizard.run(), 0);
  for (const entry of ran) {
    assert.deepEqual(entry.args.slice(-2), ["--database", databasePath], entry.command);
  }
});
