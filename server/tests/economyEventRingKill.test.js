"use strict";

// Economy event ring kill -9 (b29 L11 step 2a): the chunked ring survives a hard kill as well as the
// flat row did. A worker adds 20 events (one save each, crossing a chunk boundary and trimming the
// oldest chunk) and is SIGKILLed before the durable flush or after it; the store is read back. The
// ring read back is the seeded one or the final one -- or one of the saves between them, each a whole
// ring -- never a ring with a gap, a duplicate or a stale newest chunk. Real process, isolated store.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");

const worker = path.join(__dirname, "fixtures/economyEventRingKillWorker.js");
function run(mode) {
  const result = spawnSync(process.execPath, ["--max-old-space-size=512", worker, mode], {
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined);
  const evidence = String(result.stdout).split(/\r?\n/).filter(line => line.startsWith("EVIDENCE ")).map(line => JSON.parse(line.slice(9)));
  return { result, evidence };
}

// The ring after k of the 20 saves: the last RING event IDs up to seed's newest + k.
function ringAfter(seed, k) {
  const newest = Number(seed.ids[seed.ids.length - 1].slice(4)) + k;
  const ids = [];
  for (let n = Math.max(1, newest - seed.ring + 1); n <= newest; n += 1) ids.push(`LEE-${String(n).padStart(8, "0")}`);
  return ids;
}

for (const [mode, expect] of [["kill-unflushed", "any"], ["kill-durable", "after"]]) {
  test(`${mode}: the ring read back is a whole ring from one save, never torn`, (t) => {
    const seeded = run("seed");
    assert.equal(seeded.result.status, 0, seeded.result.stderr);
    const seed = seeded.evidence[0];
    assert.deepEqual(seed.ids, ringAfter(seed, 0));
    const killed = run(mode);
    assert.ok(stoppedByHardKill(killed.result, `INTERRUPT economy ring ${mode}`), `${killed.result.stdout}\n${killed.result.stderr}`);
    assert.deepEqual(killed.evidence[0].ids, ringAfter(seed, 20));
    const read = run("read");
    assert.equal(read.result.status, 0, read.result.stderr);
    const row = read.evidence[0];
    assert.equal(row.source, "v2");
    const k = Number(row.ids[row.ids.length - 1].slice(4)) - Number(seed.ids[seed.ids.length - 1].slice(4));
    assert.ok(k >= 0 && k <= 20, `newest event moved by ${k}`);
    assert.deepEqual(row.ids, ringAfter(seed, k), "a whole ring, no gap, no duplicate");
    assert.ok(row.next >= Number(row.ids[row.ids.length - 1].slice(4)) + 1, "the counter is not behind the ring");
    if (expect === "after") assert.equal(k, 20);
    t.diagnostic(`read back the ring after ${k} of 20 saves (${row.ids.length} events)`);
  });
}
