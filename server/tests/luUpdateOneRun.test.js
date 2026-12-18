"use strict";

// fw5 piece D: the one-run update CLI (design fw5, sec 3 row D). Bite rows:
//   D1 --expect-plan mismatch -> PLAN_CHANGED, nothing changed (mutant: the flag is ignored);
//      the plan is bound AGAIN at write time, so a release that changed between approval and the
//      write is refused even when its stamp and steps are the same (PACKAGE_CHANGED checks only
//      stamps and step pins, so a changed file list sneaks past it today - control row below).
//   D2 steps[].ms present for every step, sum within 2% of wallMs; onStep carries { ms }.
//   D3 the progress file is live during the run, written through temp + rename (never a direct
//      write to the final path), and gone after the run exits on every exit path (mutants: write
//      the final path directly; skip the removal).
//   D4 --dry-run still works and changes nothing (regression), and --json carries the plan hash
//      and the step timings for scripts.
// The mutants named above are applied to a copy of the tool, never committed (AGENTS rule: RED
// with the named mutant first, then green).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const F = require("./helpers/luUpdateP5Fakes");
const { abs, writeFile, readText, snapshot, makeInstall, makePackage, fakeDeps, nextNow } = F;

const repoRoot = path.join(__dirname, "..", "..");
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const updateCli = require(path.join(repoRoot, "tools", "lu-update", "updateCli.js"));
const progress = require(path.join(repoRoot, "tools", "lu-update", "progress.js"));

const PROGRESS = progress.PROGRESS_REL;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(root, pkg, deps, extra = {}) {
  return update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(), ...extra });
}

function dryRun(root, pkg, deps, extra = {}) {
  return update.updateInstall(root, pkg, { yes: true, dryRun: true, deps, now: nextNow(), ...extra });
}

function backups(root) {
  const dir = abs(root, "_backup/lu-data");
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => !n.startsWith(".")) : [];
}

function cliIo() {
  const lines = [];
  return { lines, io: { out: (l) => lines.push(l), err: (l) => lines.push(l), stdin: { isTTY: false }, stdout: null } };
}

const WRONG_PLAN = "f".repeat(64);

// ---------------------------------------------------------------------------------------------
// D1: --expect-plan

test("D1: a dry run prints and returns the plan hash; a wrong --expect-plan is refused with PLAN_CHANGED", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const dry = await dryRun(root, pkg, fakeDeps());
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  assert.match(dry.planSha256, /^[0-9a-f]{64}$/, "the dry run result carries the plan hash");
  assert.ok(dry.lines.some((line) => /Plan hash [0-9a-f]{64}/.test(line)), "the plan lines carry the hash");

  const start = snapshot(root);
  const deps = fakeDeps();
  const result = await run(root, pkg, deps, { expectPlan: WRONG_PLAN });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.refusals[0].code, "PLAN_CHANGED");
  assert.equal(result.refusals[0].nothingChanged, true);
  assert.deepEqual(snapshot(root), start, "nothing changed");
  assert.deepEqual(backups(root), [], "no backup taken");
  assert.equal(deps.state.readState(root), null, "no state file left");
  assert.equal(fs.existsSync(abs(root, PROGRESS)), false, "progress file gone after the refusal");

  // The same refusal through the CLI: exit 2, the message and "Nothing was changed." on screen.
  const { lines, io } = cliIo();
  assert.equal(await updateCli.run(["update", pkg, "--install", root, "--yes", "--expect-plan", WRONG_PLAN], { deps: fakeDeps(), io }), 2, lines.join("\n"));
  assert.ok(lines.some((line) => /not the one you approved/.test(line)), lines.join("\n"));
  assert.ok(lines.includes("Nothing was changed."));
  assert.deepEqual(snapshot(root), start);

  // A value that is not a 64-hex hash is a usage refusal, not a silent pass.
  const usage = cliIo();
  assert.equal(await updateCli.run(["update", pkg, "--install", root, "--yes", "--expect-plan", "nothex"], { deps: fakeDeps(), io: usage.io }), 2, usage.lines.join("\n"));
  assert.ok(usage.lines.some((line) => /--expect-plan wants the 64-character plan hash/.test(line)), usage.lines.join("\n"));
});

test("D1: the matching --expect-plan runs the approved plan", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const dry = await dryRun(root, pkg, fakeDeps());
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  const result = await run(root, pkg, fakeDeps(), { expectPlan: dry.planSha256.toUpperCase() });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(readText(root, "server/src/b.js"), "module.exports = 2;\n"); // the fixture b.js is valid JS since piece A
  assert.equal(result.planSha256, dry.planSha256, "the run reports the plan hash it executed");
});

test("D1: the plan is bound again at write time: a release that gained a file after approval is refused", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const dry = await dryRun(root, pkg, fakeDeps());
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  const start = snapshot(root);
  const deps = fakeDeps();
  const result = await update.updateInstall(root, pkg, {
    deps, now: nextNow(), yes: false, expectPlan: dry.planSha256,
    confirm() {
      // Same stamp, same steps: PACKAGE_CHANGED cannot see this; only the plan hash bound at
      // write time refuses it.
      writeFile(pkg, "server/src/sneaky.js", "sneaky\n");
      return true;
    },
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.refusals[0].code, "PLAN_CHANGED");
  assert.match(result.refusals[0].message, /changed after approval/);
  assert.equal(fs.existsSync(abs(root, "server/src/sneaky.js")), false, "the sneaked file was never applied");
  assert.deepEqual(snapshot(root), start, "nothing changed");
  assert.deepEqual(backups(root), [], "no backup taken");
  assert.equal(deps.state.readState(root), null, "no state file left");
});

test("D1 control: without --expect-plan the same post-approval change is applied today (why the hash is bound)", async (t) => {
  const root = makeInstall(t);
  // The full class: it re-reads the release at write time. (The fast class applies the plan it
  // computed before the confirmation, so a file added later is simply not applied.)
  const pkg = makePackage(t, { guard: true, marketSource: true });
  const result = await update.updateInstall(root, pkg, {
    deps: fakeDeps(), now: nextNow(), yes: false,
    confirm() {
      writeFile(pkg, "server/src/sneaky.js", "sneaky\n");
      return true;
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(readText(root, "server/src/sneaky.js"), "sneaky\n");
});

// ---------------------------------------------------------------------------------------------
// D2: the step timer

test("D2: every step carries ms, the steps sum to the wall time, and onStep sees the same ms", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const deps = fakeDeps();
  // The slowed work is the backup on the full class and the byte snapshot's verification on the fast class.
  const createBackup = deps.backup.createBackup;
  deps.backup.createBackup = async (...args) => { await sleep(60); return createBackup(...args); };
  const verifyBackup = deps.backup.verifyBackup;
  deps.backup.verifyBackup = async (...args) => { await sleep(60); return verifyBackup(...args); };
  const seenMs = [];
  const result = await run(root, pkg, deps, {
    onStep: (step, info) => { if (step === "backed-up") seenMs.push(info.ms); },
  });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.ok(Array.isArray(result.steps) && result.steps.length > 1, "the result carries a steps table");
  for (const step of result.steps) {
    assert.equal(typeof step.step, "string");
    assert.equal(typeof step.ms, "number", `step ${step.step} carries ms`);
    assert.ok(step.ms >= 0, `step ${step.step} has a non-negative ms`);
  }
  const backedUp = result.steps.find((s) => s.step === "backed-up");
  assert.ok(backedUp, "the backed-up marker is timed");
  assert.ok(backedUp.ms >= 50, `backed-up covers the slowed backup (got ${backedUp.ms} ms)`);
  assert.equal(seenMs.length, 1, "onStep fired once for backed-up");
  assert.equal(typeof seenMs[0], "number");
  assert.ok(seenMs[0] >= 50, `onStep carries the step's ms (got ${seenMs[0]} ms)`);
  const sum = result.steps.reduce((total, s) => total + s.ms, 0);
  assert.ok(Math.abs(sum - result.wallMs) <= Math.max(Math.round(result.wallMs * 0.02), 5),
    `steps sum ${sum} ms within 2% of wall ${result.wallMs} ms`);
  assert.ok(result.steps.some((s) => s.step === "finished"), "the tail after the last marker is timed too");
});

// ---------------------------------------------------------------------------------------------
// D3: the progress file

test("D3: the progress file is live, atomic (temp + rename, never a direct write) and gone after the run", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const seen = { tmp: 0, renamed: 0, direct: [] };
  const realWrite = fs.writeFileSync;
  const realRename = fs.renameSync;
  const progressAbs = abs(root, PROGRESS);
  fs.writeFileSync = function spyWrite(file, ...rest) {
    if (typeof file === "string") {
      if (path.resolve(file) === progressAbs) seen.direct.push(file);
      else if (file.startsWith(`${progressAbs}.lu-update-tmp`)) seen.tmp += 1;
    }
    return realWrite.call(fs, file, ...rest);
  };
  fs.renameSync = function spyRename(from, to, ...rest) {
    if (typeof to === "string" && path.resolve(to) === progressAbs) seen.renamed += 1;
    return realRename.call(fs, from, to, ...rest);
  };
  try {
    const result = await run(root, pkg, fakeDeps(), {
      onStep: (step) => {
        if (step === "backed-up") {
          // Mid-run: a watcher reads a complete, current file (atomic rename, no torn write).
          const live = JSON.parse(fs.readFileSync(progressAbs, "utf8"));
          assert.equal(live.op, "update");
          assert.equal(live.dryRun, false);
          assert.equal(live.step, "backed-up");
          assert.ok(Array.isArray(live.steps) && live.steps.every((s) => typeof s.ms === "number"), "timings so far are in the file");
          assert.match(live.updatedTs, /^\d{4}-\d{2}-\d{2}T/, "an absolute timestamp for staleness checks");
        }
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
  } finally {
    fs.writeFileSync = realWrite;
    fs.renameSync = realRename;
  }
  assert.ok(seen.tmp >= 1, "the progress file is written through a temp file");
  assert.ok(seen.renamed >= 1, "the temp file is renamed over the progress file");
  assert.deepEqual(seen.direct, [], "no write ever targets the progress file directly");
  assert.equal(fs.existsSync(progressAbs), false, "gone after the run exits");
});

test("D3: a refused run and a dry run also remove the progress file; a crashing run's exit code path keeps it gone", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const cancelled = await update.updateInstall(root, pkg, {
    deps: fakeDeps(), now: nextNow(), yes: false, confirm: () => false,
  });
  assert.equal(cancelled.refusals[0].code, "CANCELLED");
  assert.equal(fs.existsSync(abs(root, PROGRESS)), false, "gone after a refusal");

  const dry = await dryRun(root, pkg, fakeDeps());
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  assert.equal(fs.existsSync(abs(root, PROGRESS)), false, "gone after a dry run");

  const crashed = await run(root, makePackage(t, { release: "261115.9" }), fakeDeps(), { simulateCrashAt: (step) => step === "backed-up" });
  assert.equal(crashed.ok, false, JSON.stringify(crashed));
  assert.equal(crashed.crashed, true);
  assert.equal(fs.existsSync(abs(root, PROGRESS)), false, "gone after a simulated crash");
});

// ---------------------------------------------------------------------------------------------
// D4: --dry-run regression

test("D4: --dry-run still works, changes nothing, and --json carries the plan hash and the timings", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const start = snapshot(root);
  const { lines, io } = cliIo();
  assert.equal(await updateCli.run(["update", pkg, "--install", root, "--dry-run"], { deps: fakeDeps(), io }), 0, lines.join("\n"));
  assert.ok(lines.includes("Dry run: nothing was changed."));
  assert.ok(lines.some((line) => /Plan hash [0-9a-f]{64}/.test(line)), "the plan hash is printed for --expect-plan");
  assert.deepEqual(snapshot(root), start, "the dry run changed nothing");
  assert.deepEqual(backups(root), [], "no backup taken");
  assert.equal(fs.existsSync(abs(root, PROGRESS)), false);

  const json = cliIo();
  assert.equal(await updateCli.run(["update", pkg, "--install", root, "--dry-run", "--json"], { deps: fakeDeps(), io: json.io }), 0, json.lines.join("\n"));
  const parsed = JSON.parse(json.lines[json.lines.length - 1]);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.match(parsed.planSha256, /^[0-9a-f]{64}$/, "scripts read the plan hash from --json");
  assert.ok(Array.isArray(parsed.steps) && parsed.steps.length > 0, "scripts read the step timings from --json");
  assert.equal(typeof parsed.wallMs, "number");
  assert.deepEqual(snapshot(root), start, "the json dry run changed nothing either");

  // A dry run with the matching --expect-plan is the kit's approval step and must pass.
  const approved = await dryRun(root, pkg, fakeDeps(), { expectPlan: parsed.planSha256 });
  assert.equal(approved.ok, true, JSON.stringify(approved.refusals));
  // ... and one with a wrong hash is refused before anything happens.
  const refused = await dryRun(root, pkg, fakeDeps(), { expectPlan: WRONG_PLAN });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.refusals[0].code, "PLAN_CHANGED");
  assert.deepEqual(snapshot(root), start);
});

// ---------------------------------------------------------------------------------------------
// D5 (fix round 1, Opus FINAL): what --expect-plan binds, the equals form, the Steps: log line,
// and the commands that must refuse the flag.

test("D5: the plan hash binds file CONTENTS: bytes swapped after approval (same names, stamp, steps) -> PLAN_CHANGED", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const dry = await dryRun(root, pkg, fakeDeps());
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  const start = snapshot(root);
  const deps = fakeDeps();
  const result = await update.updateInstall(root, pkg, {
    deps, now: nextNow(), yes: false, expectPlan: dry.planSha256,
    confirm() {
      writeFile(pkg, "server/src/b.js", "SWAPPED AFTER APPROVAL\n"); // an already-planned file, new bytes
      return true;
    },
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.refusals[0].code, "PLAN_CHANGED");
  assert.deepEqual(snapshot(root), start, "nothing changed");
  assert.deepEqual(backups(root), [], "no backup taken");
  assert.equal(fs.existsSync(abs(root, "server/src/b.js")), false, "the swapped file was never applied");
});

test("D5: the plan hash binds the package stamp (commit): same files, other commit -> other hash", async (t) => {
  const root = makeInstall(t);
  const a = await dryRun(root, makePackage(t), fakeDeps());
  const b = await dryRun(root, makePackage(t, { commit: "c".repeat(40) }), fakeDeps());
  assert.equal(a.ok, true, JSON.stringify(a.refusals));
  assert.equal(b.ok, true, JSON.stringify(b.refusals));
  assert.notEqual(a.planSha256, b.planSha256, "stamp.commit is part of the approved plan");
});

test("D5: the equals form --expect-plan=<hash> is parsed (a wrong hash is refused), never silently ignored", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const start = snapshot(root);
  const { lines, io } = cliIo();
  assert.equal(await updateCli.run(["update", pkg, "--install", root, "--yes", `--expect-plan=${WRONG_PLAN}`], { deps: fakeDeps(), io }), 2, lines.join("\n"));
  assert.ok(lines.some((line) => /not the one you approved/.test(line)), lines.join("\n"));
  assert.deepEqual(snapshot(root), start, "nothing changed");
  // A boolean flag with a value (--dry-run=false would otherwise run a REAL update) is a usage refusal.
  const bool = cliIo();
  assert.equal(await updateCli.run(["update", pkg, "--install", root, "--yes", "--dry-run=false"], { deps: fakeDeps(), io: bool.io }), 2, bool.lines.join("\n"));
  assert.deepEqual(snapshot(root), start, "nothing changed");
});

test("D5: the Steps: line reaches update.log in the backup folder", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const result = await run(root, pkg, fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  const log = fs.readFileSync(path.join(result.backup.path, "update.log"), "utf8");
  assert.match(log, /Steps: .*checked \d+ ms.*finished \d+ ms \(wall [\d.]+ s\)/);
});

test("D5: install / repair / undo-update / confirm-update refuse --expect-plan like hot-apply (nothing changed)", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t);
  const start = snapshot(root);
  for (const argv of [
    ["install", pkg, "--install", path.join(root, "..", "new-install"), "--expect-plan", WRONG_PLAN],
    ["repair", pkg, "--install", root, "--expect-plan", WRONG_PLAN],
    ["undo-update", "--install", root, "--expect-plan", WRONG_PLAN],
    ["hot-apply", pkg, "--install", root, "--expect-plan", WRONG_PLAN],
  ]) {
    const { lines, io } = cliIo();
    assert.equal(await updateCli.run(argv, { deps: fakeDeps(), io }), 2, `${argv[0]}: ${lines.join("\n")}`);
    assert.ok(lines.some((line) => /--expect-plan belongs to the update command/.test(line)), `${argv[0]}: ${lines.join("\n")}`);
    assert.deepEqual(snapshot(root), start, `${argv[0]}: nothing changed`);
  }
});
