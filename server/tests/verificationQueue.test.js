"use strict";
const test = require("node:test");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { acquire, status, reportFor } = require("../../tools/xeve-port/verification-queue");

test("a separate runner waits for the live owner instead of borrowing its report", async () => {
  const cp = require("node:child_process");
  const { once } = require("node:events");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verify-process-"));
  let lease, child;
  try {
    lease = await acquire(root, { session: "parent", commit: "one" });
    child = cp.spawn(process.execPath, ["-e", `
      const q = require(process.argv[1]);
      q.acquire(process.argv[2], { session: 'child', commit: 'two' }, {
        pollMs: 5, waitMs: 3000, onWait: () => process.send('queued'),
      }).then(lease => { process.send(lease.ticket); lease.release(); process.disconnect(); })
        .catch(error => { console.error(error); process.exitCode = 1; process.disconnect(); });
    `, require.resolve("../../tools/xeve-port/verification-queue"), root], { stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
    const exited = once(child, "exit");
    const timeout = AbortSignal.timeout(5000);
    assert.equal((await once(child, "message", { signal: timeout }))[0], "queued");
    assert.equal(status(root).active.commit, "one");
    const acquired = once(child, "message", { signal: timeout });
    lease.release();
    const [ticket] = await acquired;
    assert.equal(ticket.commit, "two");
    assert.notEqual(ticket.id, lease.ticket.id);
    assert.deepEqual(await exited, [0, null]);
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, "exit").catch(() => {}); }
    lease?.release(); fs.rmSync(root, { recursive: true, force: true });
  }
});

test("queued sessions keep their own identity, acquire in order, and release only their lock", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verify-queue-"));
  let a, b;
  try {
    a = await acquire(root, { session: "first", branch: "a", commit: "abc", source: "/a" });
    const waiting = acquire(root, { session: "second", branch: "b", commit: "def", source: "/b" }, { pollMs: 5 });
    assert.equal(status(root).active.session, "first");
    assert.equal(status(root).waiting[0].session, "second");
    a.update({ children: [process.pid] });
    assert.equal(status(root).active.commit, "abc");
    a.release();
    b = await waiting;
    assert.equal(status(root).active.session, "second");
    assert.notEqual(a.ticket.id, b.ticket.id);
    a.release();
    assert.equal(status(root).active.commit, "def");
    b.release();
    assert.deepEqual(status(root), { active: null, waiting: [] });
  } finally { a?.release(); b?.release(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("timeout and cancellation remove their tickets without touching an existing runner", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verify-cancel-"));
  let a;
  try {
    a = await acquire(root, { session: "owner" });
    await assert.rejects(acquire(root, { session: "timeout" }, { waitMs: 0 }), /timed out in queue/);
    const controller = new AbortController();
    const waiting = acquire(root, { session: "cancelled" }, { signal: controller.signal });
    controller.abort();
    await assert.rejects(waiting, /cancelled/);
    assert.equal(status(root).active.session, "owner");
    assert.deepEqual(status(root).waiting, []);
    assert.throws(() => reportFor(root, "../wrong"), /run ID/);
    assert.throws(() => reportFor(root, a.ticket.id), /No report yet/);
  } finally { a?.release(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("the CLI rejects changed queued source and reports the exact session without starting an install", async () => {
  const cp = require("node:child_process");
  const { once } = require("node:events");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "verify-source-"));
  const source = path.join(base, "source"), root = path.join(base, "runs");
  let child;
  try {
    fs.mkdirSync(path.join(source, "tools/xeve-port"), { recursive: true });
    fs.mkdirSync(path.join(source, "server/scripts"), { recursive: true });
    for (const file of ["verify-isolated.js", "verification-queue.js", "isolated-paths.js", "isolated-native-addon.js"]) {
      fs.copyFileSync(path.resolve(__dirname, "../../tools/xeve-port", file), path.join(source, "tools/xeve-port", file));
    }
    const input = path.join(source, "server/scripts/verifyExample.js");
    fs.writeFileSync(input, "// original\n");
    const git = (...args) => cp.execFileSync("git", ["-C", source, ...args], { stdio: "pipe" });
    git("init"); git("config", "core.autocrlf", "false"); git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "fixture");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, ".evejs-port-install.json"), JSON.stringify({ kind: "evejs-isolated-port-v1" }));
    const lock = path.join(root, "install.lock");
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, session: "other runner" }));
    const runner = path.join(source, "tools/xeve-port/verify-isolated.js");
    child = cp.spawn(process.execPath, [runner, "--working-tree", "--root", root, "--session", "queued-source", "--wait-seconds", "5"],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "", error = "";
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stderr.on("data", s => { error += s; });
    const exited = once(child, "exit");
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No queue notice: ${output} ${error}`)), 5000);
      child.once("error", e => { clearTimeout(timer); reject(e); });
      child.stdout.on("data", s => { output += s; if (output.includes("Queued run-")) { clearTimeout(timer); resolve(); } });
    });
    fs.writeFileSync(input, "// source changed after queuing\n");
    fs.unlinkSync(lock);
    assert.deepEqual(await exited, [2, null], error);
    assert.match(error, /Working tree changed while queued/);
    const id = /Queued (run-[a-zA-Z0-9-]+)/.exec(output)[1];
    const report = reportFor(root, id);
    assert.equal(report.runId, id);
    assert.equal(report.session, "queued-source");
    assert.equal(report.source, source);
    assert.equal(report.complete, false);
    assert.deepEqual(report.stages, [], "no install, database or market was started");
    const result = cp.spawnSync(process.execPath, [runner, "--status", "--root", root, "--run-id", id], { encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).runId, id);
    assert.equal(status(root).active, null);
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, "exit").catch(() => {}); }
    fs.rmSync(base, { recursive: true, force: true });
  }
});
