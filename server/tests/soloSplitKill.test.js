"use strict";

// Solo split kill -9 (design 4.3, proof SS-8): a split is either wholly in the saved world or not at all.
// A worker splits one of two idle hauler wings and is SIGKILLed before any save, inside the durable flush,
// or after it; the store is then read back and booted. Real process, isolated test store, no world data.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");

const worker = path.join(__dirname, "fixtures/soloSplitKillWorker.js");
function run(mode) {
  const result = spawnSync(process.execPath, ["--max-old-space-size=512", worker, mode], {
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined);
  const evidence = String(result.stdout).split(/\r?\n/).filter(line => line.startsWith("EVIDENCE ")).map(line => JSON.parse(line.slice(9)));
  return { result, evidence };
}
const flightCount = row => Object.keys(row.flights).length;

for (const [mode, expect] of [["kill-unsaved", "before"], ["kill-unflushed", "either"], ["kill-durable", "after"]]) {
  test(`${mode}: the restarted world has the whole split or none of it, pilots conserved, no row left held`, (t) => {
    const seeded = run("seed");
    assert.equal(seeded.result.status, 0, seeded.result.stderr);
    const before = seeded.evidence[0];
    assert.equal(flightCount(before), 2);
    const killed = run(mode);
    assert.ok(stoppedByHardKill(killed.result, `INTERRUPT solo split ${mode}`), `${killed.result.stdout}\n${killed.result.stderr}`);
    const after = killed.evidence[0];
    assert.equal(flightCount(after), 4, "one wing became three solos in memory");
    const read = run("read");
    assert.equal(read.result.status, 0, read.result.stderr);
    const row = read.evidence[0];
    assert.deepEqual(row.audit, [], "no torn save: every actor in exactly one flight");
    assert.equal(row.pilots, before.pilots);
    if (expect === "before") assert.deepEqual(row.flights, before.flights);
    else if (expect === "after") {
      assert.deepEqual(row.flights, after.flights);
      assert.ok(row.held.length > 0, "the split rows were saved with their hold, so the boot clearing is exercised");
    }
    else assert.ok([JSON.stringify(before.flights), JSON.stringify(after.flights)].includes(JSON.stringify(row.flights)),
      JSON.stringify(row.flights));
    t.diagnostic(`read back ${flightCount(row)} flights, ${row.held.length} held on disk`);
    // b29 L11 2c: every flight row on disk has its cold row at the same coldRev. The split rewrites the
    // parent's cold part (roleSequence) -> rev 2, and each solo gets a new cold row -> rev 1.
    const { main, cold } = row.coldRows;
    assert.deepEqual(Object.keys(main).sort(), Object.keys(row.flights).sort());
    for (const [flightID, rev] of Object.entries(main)) {
      assert.ok(Number.isSafeInteger(rev) && rev >= 1, `${flightID} main row carries a coldRev`);
      assert.equal(cold[flightID], rev, `${flightID} cold row at the main row's coldRev`);
    }
    const split = flightCount(row) === 4;
    assert.equal(Object.values(main).some(rev => rev > 1), split, "the killed save rewrote the parent's cold row");
    t.diagnostic(`cold rows ${JSON.stringify(cold)}`);
    // b29 L11 lever A: every pilot row on disk takes its system from its flight (the split moved pilots
    // between flights in the killed save), and every pilot loads its flight's system.
    assert.deepEqual(row.coldRows.mirror, { marker: row.pilots, explicit: 0 });
    assert.deepEqual(row.offFlight, []);
    assert.equal(row.bootChanges, 0, "the boot tick changed nothing");
    assert.deepEqual(row.afterBoot.held, [], "marks read from disk are cleared at boot");
    assert.deepEqual(row.afterBoot.audit, []);
  });
}
