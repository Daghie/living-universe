"use strict";

// b23 D1.3 census (spec SPEC-b23-D1 R3): every call that can fall back to a
// synchronous flushTableSync("npcRuntimeState") -- the game-thread fence that
// froze the 4-day run for seconds when the disk was locked -- is listed here,
// per file, with why it is still synchronous. A new one fails this test: pass
// { queue: true } and handle the pending result the way miningSiteFence does
// (keep the pending flush and its journal epoch; do not re-stage on retry), or
// add it below with its reason and get it reviewed.
//
// Counted shapes (comments and function definitions are skipped):
//   flushDurablyUnqueued livingStateStore/stateStore .flushDurably() with no options,
//                        or with options that are not a literal { queue: true }
//                        (an options object without queue is still a sync fence)
//   persistStateDurably  livingUniverseRuntime/livingRetirementRuntime sync checkpoint
//   durableTrue          economy persistState(..., { durable: true }) -> flushDurably()
//
// Classification from code reading on 14 Nov 2026 (b23 D1.3, see
// docs/FLEET-SCALE.md "Synchronous save fences"). TICK means it runs during
// play; BOOT means startup, shutdown, migration, reset or an admin command only.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const SRC = path.join(__dirname, "..", "src");

const ALLOWED = {
  // TICK: known-space ice checkpoints (retry with back-off), alliance-defence
  // strategy save, mining-mission ice release; BOOT: migration flush, reset (x2).
  // TICK (b30): the capsuleer fence's cap fallback, at most one per pass, after a
  // row waited two persist intervals (it replaced a checkpoint per loss batch/rejoin).
  // #430 (b31): the lowsec site ledgers (Curse refills, pirate home deposits) moved to
  // persistStateDurablyBounded (resumable, shared 250 ms budget), so one call less here.
  // b31 P4a: +1 = luCheckpoint (the ports it replaced were references, not calls).
  "space/npc/ambientTraffic/livingUniverseRuntime.js": { flushDurablyUnqueued: 7, persistStateDurably: 17 },
  // TICK: custody ports keep their synchronous contract on purpose: they restore
  // a before-image after a refused checkpoint, and queueing would make the retry
  // dirty its own saved step forever (see the comment above checkpoint()).
  // BOOT (W5 BT-2'): persistStartupDurably's two synchronous calls - the rollback / no-journal-epoch fallback (the start-up's old
  // synchronous fence) and the fence after the worker's acknowledgement, which finds nothing owed. The three 'startup' fences of
  // completeStartup (livingUniverseRuntime: 20 -> 17) call persistStartupDurably, which queues first ({ queue: true }, pending pattern).
  "space/npc/ambientTraffic/livingRetirementRuntime.js": { flushDurablyUnqueued: 1, persistStateDurably: 6 },
  // The wrappers themselves (flushHandoff fallback, unqueued flushDurably).
  "space/npc/ambientTraffic/livingUniverseState.js": { flushDurablyUnqueued: 2 },
  // TICK: economy pulse durable checkpoints (faction source records, restock
  // revisions, freight loss) -- stock moves only after the source record is on
  // disk; the store's flushDurably takes no queue option. BOOT: shutdown, reset.
  // fenceEconomyState (#460): stateStore.flushDurably(fenceOptions) -- bounded
  // sync wait for retryable callers (#430b), plain sync otherwise; no queue.
  // R38 (W36/W37): an unchanged retryable caller takes stateStore.stageDurably()'s receipt
  // (a queued handoff, not counted here) and polls it on later attempts instead of
  // re-writing the dirty economy; flushDurably stays the first-attempt fence.
  "space/npc/ambientTraffic/livingEconomyRuntime.js": { flushDurablyUnqueued: 4, durableTrue: 19 },
  "space/npc/ambientTraffic/livingEconomyState.js": { durableTrue: 1 },
  "space/npc/ambientTraffic/livingEconomyPulseStages/10-salvageRecovery.js": { durableTrue: 1 },
  "space/npc/ambientTraffic/livingFactionCheckpoint.js": { durableTrue: 1 },
  // TICK: the faction freight checkpoint. b25: the runtime hands in checkpointOrThrow, so a
  // fence that only timed out is pending (retried next pass); #430 (b31): it waits from the
  // shared 250 ms budget (boundedWait, economy.faction-freight); the plain persist() line stays
  // as the fallback without it.
  "space/npc/ambientTraffic/livingFactionLogistics.js": { durableTrue: 2 },
};

const PATTERNS = {
  // No-arg, or any argument other than a literal { queue: true } (a caller label after it,
  // { queue: true, caller: "..." }, is still queued: b29 fence tags).
  flushDurablyUnqueued: /\bflushDurably\((?!\s*\{\s*queue:\s*true\s*[,}])/g,
  persistStateDurably: /\bpersistStateDurably\(/g,
  durableTrue: /\bdurable:\s*true\b/g,
};
// durable:true is an option name other domains use for other tables; count it
// only in the economy files whose persistState turns it into flushDurably().
const DURABLE_TRUE_FILES = /livingEconomy|livingFaction/;

function countFile(relative) {
  const lines = fs.readFileSync(path.join(SRC, relative), "utf8").split("\n")
    .filter(line => !/^\s*(async\s+)?function\s/.test(line) && !/^\s*(\/\/|\*)/.test(line));
  const text = lines.join("\n");
  const counts = {};
  for (const [name, pattern] of Object.entries(PATTERNS)) {
    if (name === "durableTrue" && !DURABLE_TRUE_FILES.test(relative)) continue;
    const found = (text.match(pattern) || []).length;
    if (found) counts[name] = found;
  }
  return counts;
}

function walk(directory, out = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith(".js")) out.push(path.relative(SRC, full).split(path.sep).join("/"));
  }
  return out;
}

test("every possible synchronous npcRuntimeState fence is in the census", () => {
  const files = [
    ...walk(path.join(SRC, "space/npc/ambientTraffic")),
    ...walk(path.join(SRC, "_secondary")),
  ];
  const found = {};
  for (const file of files) {
    const counts = countFile(file);
    if (Object.keys(counts).length) found[file] = counts;
  }
  for (const [file, counts] of Object.entries(found)) {
    assert.deepEqual(counts, ALLOWED[file] || {},
      `${file}: sync-fence census changed. A new fence must queue ({ queue: true } with the ` +
      "pending pattern) or be listed with its reason; a removed one updates the census.");
  }
  for (const file of Object.keys(ALLOWED)) {
    assert.ok(found[file], `${file}: listed in the census but has no sync fences left; remove it`);
  }
});

test("mutant: one more unqueued flushDurably() is caught", () => {
  const counts = countFile("space/npc/ambientTraffic/livingUniverseState.js");
  counts.flushDurablyUnqueued += 1;
  assert.notDeepEqual(counts, ALLOWED["space/npc/ambientTraffic/livingUniverseState.js"]);
});

test("the unqueued shape counts option calls without queue, not queued ones", () => {
  const pattern = PATTERNS.flushDurablyUnqueued;
  const count = (source) => (source.match(pattern) || []).length;
  assert.equal(count("store.flushDurably()"), 1);
  assert.equal(count("store.flushDurably(fenceOptions)"), 1);
  assert.equal(count("store.flushDurably({ syncWaitMs: 50, caller: \"x\" })"), 1);
  assert.equal(count("store.flushDurably({ queue: true })"), 0);
  assert.equal(count("store.flushDurably({ queue: true, caller: \"lu.x\" })"), 0);
  assert.equal(count("store.flushDurably({ caller: \"lu.x\" })"), 1);
  assert.equal(count("store.flushDurably({ queue: false, caller: \"lu.x\" })"), 1);
});
