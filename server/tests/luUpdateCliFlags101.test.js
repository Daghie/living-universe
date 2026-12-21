"use strict";

// 1.0.1 UPD-03 / UPD-04 / UPD-08 (FLAWS-UPDATE rows 1, 4, 5): the update CLI refuses an option it
// does not know (a typo such as --dryrun used to run a REAL update), --help never acts, a flag never
// swallows the next word, hot-apply is routed by tools/lu-update.js, and a full-class update whose
// readiness publish was refused stops the server instead of only warning.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { tempDir } = require("./helpers/luUpdateP5Fakes");
const repoRoot = path.join(__dirname, "..", "..");
const updateCli = require(path.join(repoRoot, "tools", "lu-update", "updateCli.js"));
const luUpdate = require(path.join(repoRoot, "tools", "lu-update.js"));
const luUpdateGuard = require(path.join(repoRoot, "server", "src", "_secondary", "luUpdateGuard.js"));

function capture() {
  const out = [], err = [];
  return { out, err, io: { out: (l) => out.push(l), err: (l) => err.push(l), stdin: { isTTY: false }, stdout: process.stdout } };
}

// Any real update would first try the install folder; an empty temp folder keeps every row harmless.
function emptyFolder(t) { return tempDir(t, "lu-cli101-"); }

test("UPD-03a a mistyped --dryrun is refused with the valid list, never run", async (t) => {
  const c = capture();
  const code = await updateCli.run(["update", "--install", emptyFolder(t), "--yes", "--dryrun"], { io: c.io });
  assert.equal(code, 2);
  assert.match(c.err.join("\n"), /Unknown option: --dryrun/);
  assert.match(c.err.join("\n"), /--dry-run/, "names the valid option");
  assert.match(c.err.join("\n"), /Nothing was changed/);
});

test("UPD-03b a mistyped --expect_plan is refused, not dropped", async (t) => {
  const c = capture();
  const code = await updateCli.run(["update", "--install", emptyFolder(t), "--expect_plan", "a".repeat(64)], { io: c.io });
  assert.equal(code, 2);
  assert.match(c.err.join("\n"), /Unknown option: --expect_plan/);
  assert.match(c.err.join("\n"), /--expect-plan/);
});

test("UPD-03c an unknown short option and an unknown option on another command are refused", async (t) => {
  for (const argv of [["update", "-x"], ["recover", "--dry-run"], ["confirm-update", "--dry-run"], ["status", "--bogus=1"]]) {
    const c = capture();
    const code = await updateCli.run([...argv, "--install", emptyFolder(t)], { io: c.io });
    assert.equal(code, 2, argv.join(" "));
    assert.match(c.err.join("\n"), /Unknown option/, argv.join(" "));
  }
});

test("UPD-03d --help and -h print usage, exit 0 and do nothing, on every command that can act", async (t) => {
  for (const command of ["update", "hot-apply", "recover", "status", "confirm-update", "create-receipts", "rewrite-linux-conf"]) {
    for (const flag of ["--help", "-h"]) {
      const c = capture();
      const folder = emptyFolder(t);
      const code = await updateCli.run([command, "--install", folder, flag], { io: c.io });
      assert.equal(code, 0, `${command} ${flag}`);
      assert.match(c.out.join("\n"), /^Usage: node tools\/lu-update\.js /, `${command} ${flag}`);
      assert.deepEqual(fs.readdirSync(folder), [], "nothing written");
    }
  }
});

test("UPD-03e a boolean flag never swallows the release folder that follows it", () => {
  const args = updateCli.parseArgs(["update", "--json", "rel", "--dry-run", "x"]);
  assert.deepEqual(args._, ["update", "rel", "x"]);
  assert.equal(args.json, true);
});

test("UPD-03f every option the CLI reads is in its command's list (no valid option is refused)", async (t) => {
  const c = capture();
  const code = await updateCli.run(["update", "--install", emptyFolder(t), "--dry-run", "--yes", "--require-fast", "--json", "--label", "x", "--expect-plan", "b".repeat(64)], { io: c.io });
  assert.doesNotMatch(c.err.join("\n"), /Unknown option/);
  assert.ok(code === 0 || code === 1 || code === 2, `exit ${code}`);
});

test("UPD-04 tools/lu-update.js routes hot-apply like the other release commands", async () => {
  // An argv only the update CLI answers: without the routing, the main parser's own help/usage
  // would reply 'Unknown option' differently (it has no hot-apply option list) or print USAGE.
  const out = [];
  const code = await luUpdate.main(["hot-apply", "--bogus"], { write: (s) => out.push(s) });
  const text = out.join("");
  assert.equal(code, 2, text);
  assert.match(text, /Unknown option: --bogus/);
  assert.match(text, /hot-apply accepts: --install/);
  assert.doesNotMatch(text, /Unknown command/);
  const usage = [];
  await luUpdate.main(["--help"], { write: (s) => usage.push(s) });
  assert.match(usage.join(""), /hot-apply/, "the main usage lists it");
});

test("UPD-08 a full-class refused readiness stops the server with the way out", () => {
  const writes = [], exits = [];
  const refused = { ok: false, code: "LU_WORLD_WITNESS_REFUSED", message: "boot step threw" };
  const result = luUpdateGuard.stopOnRefusedReadiness(refused, { installRoot: path.join(repoRoot, "x-never-read"), processRef: {}, write: (s) => writes.push(s), exit: (c) => exits.push(c) });
  assert.equal(result.stopped, true);
  assert.deepEqual(exits, [1]);
  assert.match(writes.join(""), /LU_WORLD_WITNESS_REFUSED/);
  assert.match(writes.join(""), /undo-update/);
});

test("UPD-08 a ready, skipped or fast-class (first-start recorder) outcome is never stopped here", () => {
  const exits = [];
  const root = path.join(repoRoot, "x-never-read");
  const opts = { installRoot: root, write: () => {}, exit: (c) => exits.push(c) };
  assert.equal(luUpdateGuard.stopOnRefusedReadiness({ ok: true, ready: true }, opts).stopped, false);
  assert.equal(luUpdateGuard.stopOnRefusedReadiness({ ok: true, skipped: true }, opts).stopped, false);
  const processRef = { [Symbol.for("evejs.luFirstStartRecorder")]: { installRoot: root, notes: {} } };
  const fast = luUpdateGuard.stopOnRefusedReadiness({ ok: false, code: "X" }, { ...opts, processRef });
  assert.equal(fast.stopped, false);
  assert.deepEqual(exits, [], "no exit for any of them");
});

test("UPD-08 the listener calls it right after the warning, before ticking", () => {
  const source = fs.readFileSync(path.join(repoRoot, "server", "src", "network", "tcp", "index.js"), "utf8");
  const warn = source.indexOf("NPC world readiness unconfirmed");
  const stop = source.indexOf("stopOnRefusedReadiness(readiness, { bootOutcome })");
  const tick = source.indexOf("spaceRuntime.startTicking()", warn);
  assert.ok(warn > 0 && stop > warn && stop < tick, `warn ${warn} stop ${stop} tick ${tick}`);
});

test("UPD-08 P1 a healthy boot where LU start-up did not run (LU off) is never stopped", () => {
  const exits = [], writes = [];
  const opts = { installRoot: path.join(repoRoot, "x-never-read"), write: (s) => writes.push(s), exit: (c) => exits.push(c) };
  const refused = { ok: false, code: "LU_WORLD_WITNESS_REFUSED", message: "did not complete (off)" };
  for (const bootOutcome of [{ ran: false, reason: "livingUniverseEnabled=false" }, { ran: false, reason: "EVEJS_LIVING_UNIVERSE_BOOT_START=0" }]) {
    const r = luUpdateGuard.stopOnRefusedReadiness(refused, { ...opts, bootOutcome });
    assert.equal(r.stopped, false);
  }
  assert.deepEqual(exits, [], "no exit when LU start-up was skipped on purpose");
  assert.match(writes.join(""), /LU is off, so this update cannot be confirmed/);
  assert.match(writes.join(""), /undo-update/);
  // A start-up that ran and failed, or threw, still stops.
  assert.equal(luUpdateGuard.stopOnRefusedReadiness(refused, { ...opts, bootOutcome: { ran: true, done: false } }).stopped, true);
  assert.equal(luUpdateGuard.stopOnRefusedReadiness(refused, { ...opts, bootOutcome: { ran: false, error: "boom" } }).stopped, true);
  assert.deepEqual(exits, [1, 1]);
});

test("UPD-01 an update never edits settings; it prints the command for each recommended flip", async (t) => {
  const linuxConf = require(path.join(repoRoot, "tools", "lu-update", "linuxConf.js"));
  const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
  const firstStart = require(path.join(repoRoot, "tools", "lu-update", "firstStart.js"));
  const flips = require(path.join(repoRoot, "tools", "lu-update", "recommendedFlips.js"));
  assert.deepEqual([...flips.RECOMMENDED_FLIPS], [], "1.0.1 ships an empty list (no recommended flip carried)");
  const install = emptyFolder(t);
  const settings = path.join(install, "xeve.json");
  fs.writeFileSync(settings, '{"luCorpOpsEnabled":false}\n');
  const before = fs.readFileSync(settings);
  const saved = [linuxConf.readEvejsVersion, linuxConf.resolveTarget, update.updateInstall, firstStart.maybeCatchUpConfirm];
  t.after(() => { [linuxConf.readEvejsVersion, linuxConf.resolveTarget, update.updateInstall, firstStart.maybeCatchUpConfirm] = saved; });
  linuxConf.readEvejsVersion = () => "x";
  linuxConf.resolveTarget = ({ folder }) => ({ folder });
  update.updateInstall = async () => ({ ok: true, lines: [] });
  firstStart.maybeCatchUpConfirm = async () => {};
  const sample = [{ key: "luCorpOpsEnabled", why: "turns Operations on", command: "python3 -I tools/lu-update/set-corp-ops-on.py <install> --add-missing" }];
  const c = capture();
  const code = await updateCli.run(["update", path.join(install, "rel"), "--install", install, "--yes"], { io: c.io, recommendedFlips: sample });
  assert.equal(code, 0, c.err.join("\n"));
  assert.ok(c.out.some((l) => l.includes(`python3 -I tools/lu-update/set-corp-ops-on.py ${install} --add-missing`)), c.out.join("\n"));
  assert.ok(c.out.some((l) => /did not change your settings/.test(l)));
  assert.ok(fs.readFileSync(settings).equals(before), "settings file untouched");
  // The empty shipped list prints nothing, and a dry run prints no flips.
  const empty = capture();
  await updateCli.run(["update", path.join(install, "rel"), "--install", install, "--yes"], { io: empty.io });
  assert.ok(!empty.out.some((l) => /recommends/.test(l)));
  const dry = capture();
  await updateCli.run(["update", path.join(install, "rel"), "--install", install, "--dry-run"], { io: dry.io, recommendedFlips: sample });
  assert.ok(!dry.out.some((l) => /recommends/.test(l)));
});
