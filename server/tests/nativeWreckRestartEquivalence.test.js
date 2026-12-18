"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path"), { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData").linkReferenceData();

test("frozen wreck names, models, cargo, rights and expiry survive cold replay without restoring loot", { skip: reference.available ? false : reference.reason }, () => {
  const env = { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" };
  delete env.NODE_TEST_CONTEXT; delete env.NODE_TEST_WORKER_ID;
  for (const stage of ["seed", "replay", "looted", "expired"]) {
    // Heap cap 512 -> 640 MB (b31 .7/.8): measured child peaks sit just under the old cap on BOTH .7 and .8 (seed ~470 MB, replay/looted up to ~507 MB,
    // expired ~208 MB; 3 runs each, to-gates/out/wredo/wpeak.txt), so a small GC variation could push a child over the cap (earlier OOM flake). 640 keeps a ~130 MB margin; the cap is a guard, not the subject.
    const result = spawnSync(process.execPath, ["--max-old-space-size=640", path.join(__dirname, "fixtures/nativeWreckRestartWorker.js"), stage], {
      env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 256 * 1024,
    });
    process.stdout.write(`WRECK-STAGE=${stage} exit=${result.status}\n${result.stdout || ""}`);
    if (result.stderr) process.stderr.write(result.stderr);
    assert.ifError(result.error); assert.equal(result.signal, null); assert.equal(result.status, 0);
  }
});
