"use strict";

// Port 261126.2, W5 BT-1' + BT-2' (DESIGN-port-classB-boot-20261129 sections 4 + 8; strict G1-B2 bar: no game-thread fence >= 1 s,
// boot included). OWNER NOTE: boot is NOT faster. The same saves take the same time; the game thread just stops blocking on them.
//  BT-1' the boot mining preflight first awaits gameStore.waitForDirtyTableFlushes (async: the worker writes, the loop runs), then the
//        synchronous flush finds nothing in flight - no 5 s give-up, no 'direct wait timed out', no FLUSH_ERROR, game-thread stall < 1 s.
//        Real persistence worker with a 7.5 s COMMIT (fixtures/startupFlushWorker.cjs, as productionWalletAuthorityStartupFlush).
//  (BT-2' rows: portStartupFenceQueued.test.js)
//  BT-2' the LU start-up fences ('startup': population, returns-fence, persist) hand the batch to the worker (queued checkpoint) and
//        answer pending; a retry does nothing until the journal epoch passed the staged rows, never re-marks the full rewrite;
//        livingBootStart polls such a wait without counting failed attempts and without blocking.

require("./helpers/testEnv")({ durableFenceQueue: true, persistenceDirect: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const { once } = require("node:events");

const SRC = path.join(__dirname, "../src");

function runWorld(extra = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "boot-fence-"));
  const data = path.join(root, "data"); fs.mkdirSync(data);
  fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
    kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root,
    dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
  const child = fork(path.join(__dirname, "fixtures/startupFlushWorker.cjs"), [], {
    execArgv: ["--max-old-space-size=512", "--require", path.join(__dirname, "fixtures/slowPersistenceCommit.cjs")],
    env: { ...process.env, EVEJS_TEST_STORE_ROOT: root, EVEJS_GAMESTORE_DATA_DIR: data,
      SAVEFIX_DOMAIN: "mining", SAVEFIX_COMMIT_ARM: path.join(root, "arm"), SAVEFIX_COMMIT_SIGNAL: path.join(root, "commit"),
      SAVEFIX_COMMIT_MS: "7500", ...extra }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const rows = []; let output = "";
  child.stderr.on("data", c => { output += c; }); child.stdout.on("data", c => { output += c; });
  child.on("message", row => rows.push(row));
  return once(child, "exit").then(() => { fs.rmSync(root, { recursive: true, force: true }); return { rows, output }; });
}

test("BT-1a the boot preflight waits for a 7.5 s first save off the game thread: no give-up, no direct-wait timeout, no FLUSH_ERROR, stall < 1 s", { timeout: 120000 }, async () => {
  const { rows, output } = await runWorld();
  const done = rows.find(row => row.phase === "done");
  assert.ok(done, "fixture finished: " + output);
  console.log("W5-BT1a " + JSON.stringify({ elapsedMs: done.elapsedMs, maxGapMs: done.maxGapMs }));
  assert.equal(done.outcome.ok, true, JSON.stringify(done.outcome));
  assert.equal(done.enabled, 1);
  assert.ok(done.elapsedMs > 5000, "the save really took longer than the 5 s fence: " + done.elapsedMs);
  assert.ok(done.maxGapMs < 1000, `the game thread stalled ${done.maxGapMs} ms during the preflight (must be < 1000)`);
  assert.doesNotMatch(output, /direct wait timed out|shutdown flush FAILED|FLUSH_ERROR|gave up/i, "no give-up / direct wait / FLUSH_ERROR line");
  assert.match(output, /\[Startup\] preflight: waited [\d.]+ s for \d+ boot save\(s\) without blocking the game thread/);
});

test("BT-1b a save that never lands inside the budget still fails loudly (WALLET_AUTHORITY_PREFLIGHT_FLUSH_FAILED), authority not enabled", { timeout: 120000 }, async () => {
  const { rows, output } = await runWorld({ SAVEFIX_COMMIT_MS: "20000", EVEJS_STARTUP_FLUSH_RETRY_MS: "1500" });
  const done = rows.find(row => row.phase === "done");
  assert.ok(done, "fixture finished: " + output);
  console.log("W5-BT1b " + JSON.stringify({ outcome: done.outcome, elapsedMs: done.elapsedMs, maxGapMs: done.maxGapMs }) + " " + output.split("\n").filter(l => /preflight|flush|wait/i.test(l)).join(" | ").slice(0, 1500));
  assert.equal(done.outcome.ok, false);
  assert.equal(done.outcome.code, "WALLET_AUTHORITY_PREFLIGHT_FLUSH_FAILED");
  assert.equal(done.enabled, 0);
  assert.match(output, /boot saves still writing after/);
  assert.ok(done.elapsedMs < 4000, `fails at the budget, not after a synchronous flush: ${done.elapsedMs} ms`);
  assert.ok(done.maxGapMs < 1000, `the game thread is not blocked on the way to the failure: ${done.maxGapMs} ms`);
});

test("BT-1c only the boot preflight waits: the shutdown path and a store without the function are unchanged", () => {
  const text = fs.readFileSync(path.join(SRC, "services/account/productionWalletAuthorityRuntime.js"), "utf8");
  assert.equal((text.match(/waitForDirtyTableFlushes/g) || []).length >= 2, true);
  const shutdown = /function shutdown\(\) \{[\s\S]*?\n  \}\n/.exec(text)[0];
  assert.doesNotMatch(shutdown, /waitForDirtyTableFlushes|waitForBootSaves/);
  const store = fs.readFileSync(path.join(SRC, "gameStore/luSaveEngine.js"), "utf8");
  assert.match(store, /function waitForDirtyTableFlushes\(\)/);
  assert.match(store, /\.filter\(table => !host\.tableFlushHolds\.has\(table\) && !suspendedTableFlushes\.has\(table\)\)/, "held / suspended tables are not waited for");
  assert.match(store, /^\s+waitForDirtyTableFlushes,$/m, "exported");
});

// R31 condition 1 orders wallet preflight, LU startup, and the bind. Upgrade readiness
// also requires the live listening callback and a settled persistence result.
function orderOf(text, first, second) { const a = text.indexOf(first), b = text.indexOf(second); return a >= 0 && b >= 0 && a < b; }

function bindsAfterLuStartup(tcp) {
  const chain = /livingBootStart"\)\)\.beforeListen\(\)\s*\.then\(outcome => \{([\s\S]*?)\}\)\.catch\(onStartupError\)/.exec(tcp);
  const bind = "server.listen(";
  return Boolean(chain && orderOf(chain[1], "bootOutcome = outcome;", bind) &&
    tcp.indexOf(bind) === chain.index + chain[0].indexOf(bind));
}

test("BT-L the listener follows startup and readiness uses the settled result after bind", () => {
  const boot = fs.readFileSync(path.join(__dirname, "../bootstrap.js"), "utf8");
  const tcp = fs.readFileSync(path.join(SRC, "network/tcp/index.js"), "utf8");
  const bootStart = fs.readFileSync(path.join(SRC, "space/npc/ambientTraffic/livingBootStart.js"), "utf8");
  const preflight = "await productionWalletAuthorityRuntime.start()", listen = "world.tcpServer = await startTCPServer(";
  assert.ok(orderOf(boot, preflight, listen), "the preflight flush completes before the TCP server starts");
  assert.ok(bindsAfterLuStartup(tcp), "capture the LU startup result before the first bind");

  const listening = /const onListening = async \(\) => \{([\s\S]*?)\n    \};/.exec(tcp);
  assert.match(tcp, /server\.once\("listening", onListening\)/);
  assert.ok(listening, "a listening callback is registered");
  assert.match(listening[1], /publishAfterBind\(\{[\s\S]*?bootOutcome,\s*listenerBound: server\.listening,\s*isListenerBound: \(\) => server\.listening,/,
    "upgrade readiness receives the startup result and the live listener state");

  const settle = "const saves = await settle();";
  assert.ok(orderOf(bootStart, "up = runtime.startUpSlice() === true", settle));
  assert.ok(orderOf(bootStart, settle, "return { ran: true, done: saves.settled, slices, persistenceSettled: saves.settled,"));

  assert.equal(orderOf(boot.replace(preflight, "XX") + preflight, preflight, listen), false, "listen-before-preflight is detected");
  assert.equal(bindsAfterLuStartup("server.listen();\n" + tcp), false, "bind outside the LU startup callback is detected");
  const lateCapture = tcp.replace(/bootOutcome = outcome;\s*(server\.listen\([^;]+\);)/, "$1\n        bootOutcome = outcome;");
  assert.equal(bindsAfterLuStartup(lateCapture), false, "capture after the bind is detected");
});
