"use strict";
// B8 (R27 fix 5): the per-attempt busy_timeout clamp. A spent budget (<= 0) must wait 1 ms, never fall back to the 5 s default (worst case 15 s).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const sqliteStore = require("../src/gameStore/sqliteStore");

test("setBusyTimeoutMs clamps to [1, 5000]; <= 0 is 1 ms, junk is the 5 s default", t => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "busy-clamp-"));
  sqliteStore.init(path.join(dir, "s.sqlite"));
  t.after(() => { sqliteStore.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(sqliteStore.setBusyTimeoutMs(0), 1, "budget spent: 1 ms, not 5000");
  assert.equal(sqliteStore.setBusyTimeoutMs(-250), 1);
  assert.equal(sqliteStore.setBusyTimeoutMs(1), 1);
  assert.equal(sqliteStore.setBusyTimeoutMs(2500), 2500);
  assert.equal(sqliteStore.setBusyTimeoutMs(60000), 5000, "never above the 5 s default");
  assert.equal(sqliteStore.setBusyTimeoutMs(undefined), 5000);
  assert.equal(sqliteStore.setBusyTimeoutMs(NaN), 5000);
  sqliteStore.setBusyTimeoutMs(5000);
});
