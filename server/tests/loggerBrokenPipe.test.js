"use strict";

// A log line must not be able to kill the server.
//
// On 2026-09-14 it did: the process that owned the other end of stdout went away,
// the next `New connection from ...` line raised EPIPE out of `console.log`, and an
// uncaught EPIPE took the world down mid-tick with the store unflushed
// (`logs/node-reports/uncaught-exception-1789414192101-107908.json`). The guard in
// `utils/logger` drops the console echo instead; `server.log` is written on a
// separate path and keeps the line either way.
//
// These cases drive the guard the only way that proves anything: make the write
// itself throw. Both halves need covering, because they are different code paths -
// the level helpers go through `console.log`, and the packet repeat-stacker writes
// `process.stdout` raw so it can rewrite one line with a carriage return. The raw
// path is the one that was still unguarded after the first fix, and it is the path
// a real terminal takes.

require("./helpers/testEnv")({ isolate: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const log = require(path.join(repoRoot, "server/src/utils/logger"));
const config = require(path.join(repoRoot, "server/src/config"));

function brokenPipeError(code) {
  const error = new Error(`${code}: broken pipe, write`);
  error.code = code;
  error.syscall = "write";
  return error;
}

// Replaces both streams' `write` with one that throws, runs `body`, and restores
// everything - including `isTTY` and the log level, which the inline cases move.
function withBrokenStreams(code, body) {
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const originalIsTTY = process.stdout.isTTY;
  const originalLogLevel = config.logLevel;
  let writeAttempts = 0;

  process.stdout.write = () => {
    writeAttempts += 1;
    throw brokenPipeError(code);
  };
  process.stderr.write = () => {
    writeAttempts += 1;
    throw brokenPipeError(code);
  };

  try {
    body();
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    process.stdout.isTTY = originalIsTTY;
    config.logLevel = originalLogLevel;
  }

  return writeAttempts;
}

test("a broken stdout does not take the process down", async (t) => {
  await t.test("the level helpers survive EPIPE", () => {
    const attempts = withBrokenStreams("EPIPE", () => {
      assert.doesNotThrow(() => log.info("[Test] connection line"));
      assert.doesNotThrow(() => log.warn("[Test] warning line"));
      assert.doesNotThrow(() => log.error("[Test] error line"));
      assert.doesNotThrow(() => log.success("[Test] success line"));
    });
    assert.ok(attempts > 0, "the guard should have been reached by a real write attempt");
  });

  await t.test("the inline packet stacker survives EPIPE on its raw write", () => {
    withBrokenStreams("EPIPE", () => {
      config.logLevel = 2;
      process.stdout.isTTY = true;
      assert.doesNotThrow(() => log.pktOut("Test", "first()"));
      // The repeat lands on the carriage-return rewrite rather than the first write.
      assert.doesNotThrow(() => log.pktOut("Test", "first()"));
      assert.doesNotThrow(() => log.flushStack());
    });
  });

  await t.test("the other ways a closed pipe reports itself are covered too", () => {
    for (const code of ["ECONNRESET", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"]) {
      withBrokenStreams(code, () => {
        assert.doesNotThrow(() => log.info(`[Test] ${code}`), `${code} should be swallowed`);
      });
    }
  });

  // This is the half that actually saved the server. A piped stdout does not throw
  // out of `write` - it reports the failure by emitting `error`, and an `error` with
  // no listener is an uncaught exception. `emit` rethrows in that case, so calling it
  // is a faithful stand-in for the pipe closing.
  await t.test("an EPIPE emitted on stdout is not an uncaught exception", () => {
    assert.doesNotThrow(() => process.stdout.emit("error", brokenPipeError("EPIPE")));
    assert.doesNotThrow(() => process.stderr.emit("error", brokenPipeError("EPIPE")));
  });

  await t.test("a failure that is not a broken pipe still propagates", () => {
    assert.throws(
      () => process.stdout.emit("error", new Error("disk on fire")),
      /disk on fire/,
      "only a broken pipe is worth swallowing",
    );

    const originalWrite = process.stdout.write;
    const originalIsTTY = process.stdout.isTTY;
    const originalLogLevel = config.logLevel;
    process.stdout.write = () => {
      throw new Error("disk on fire");
    };
    try {
      config.logLevel = 2;
      process.stdout.isTTY = true;
      assert.throws(() => log.pktOut("Test", "raw()"), /disk on fire/);
    } finally {
      process.stdout.write = originalWrite;
      process.stdout.isTTY = originalIsTTY;
      config.logLevel = originalLogLevel;
      log.flushStack();
    }
  });
});
