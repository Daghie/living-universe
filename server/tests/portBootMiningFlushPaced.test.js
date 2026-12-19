"use strict";

// P5-a (owner 05:00 30 Nov; DESIGN-P5-boot-mining-flush-20261130): the Living Universe start-up seeds a
// baseline row for every active duty mining route and used to hand the whole seeding to the save worker as
// ONE miningRuntimeState batch (~81.8 MB on the 30 Nov rehearsal). A game-thread save fence (the GasSites
// dungeon lifecycle) queued behind that batch waited 5 s, gave up, waited 4 s more, and produced an 11.6 s
// tick gap. The seeding now flushes in GROUPS of systems and waits for each group's save, so a fence
// queued during the seeding has at most ONE small group ahead of it.
//
// These rows drive the REAL start-up on a fresh world with the mining state module wrapped by a recorder,
// so the group boundaries are what the start-up actually did. RED on 38b369432: there was one flush holding
// every seeded system (row 1) and a pending save was not waited for (row 3).

require("./helpers/testEnv")({ livingUniverse: true, durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { finishPendingSave } = require("./helpers/finishPending");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

const T1 = 1_700_000_000_000;
const ROOT = "../src/space/npc/ambientTraffic/";

// One start-up's mining state module, wrapped so every seed and every flush is recorded with the systems
// it covered. `flushPending` (1-based flush numbers) makes those flushes answer "still with the worker",
// as the store does until the batch is acknowledged.
function createHarness({ groupSystems, realMining = false } = {}) {
  const lines = [];
  const log = { info: m => lines.push(String(m)), warn: m => lines.push(String(m)), error: m => lines.push(String(m)),
    debug() {}, log() {}, success() {} };
  const calls = { seededSystems: [], groups: [], flushGroups: [], flushes: 0, seedsTotal: 0, seededRows: 0, rowsBySystem: {} };
  const real = require("../src/services/mining/miningRuntimeState");
  let sinceFlush = new Set();
  const note = (systemID, result) => {
    const seeded = Number(result && result.data && result.data.seededCount) || 0;
    if (seeded <= 0) return;
    const key = String(systemID);
    calls.seededSystems.push(key);
    sinceFlush.add(key);
    calls.seedsTotal += 1;
    calls.seededRows += seeded;
    calls.rowsBySystem[key] = (calls.rowsBySystem[key] || 0) + seeded;
  };
  const stubSeed = () => ({ success: true, data: { seededCount: 1, generatedCount: 1, bytes: 1024 } });
  const miningRuntimeState = {
    MINING_RUNTIME_TABLE: real.MINING_RUNTIME_TABLE,
    ensurePersistedAsteroidBaselines(systemID, options) {
      const result = realMining ? real.ensurePersistedAsteroidBaselines(systemID, options) : stubSeed();
      note(systemID, result);
      return result;
    },
    ensurePersistedGeneratedResourceBaselines(systemID, definitions, options) {
      const result = realMining
        ? real.ensurePersistedGeneratedResourceBaselines(systemID, definitions, options)
        : stubSeed();
      note(systemID, result);
      return result;
    },
    flushPersistedBaselines() {
      calls.flushes += 1;
      const group = [...sinceFlush];
      calls.flushGroups.push(group);
      sinceFlush = new Set();
      if (harness.flushPending.has(calls.flushes)) {
        return { success: true, data: { pendingDirty: true, flushed: true } };
      }
      const result = realMining
        ? real.flushPersistedBaselines()
        : { success: true, data: { pendingDirty: false, flushed: true } };
      // Runs AFTER the batch is queued, so a caller can measure what a fence submitted here is behind.
      if (harness.onFlush) harness.onFlush(calls.flushes, group);
      return result;
    },
  };
  const harness = {
    calls, lines, flushPending: new Set(), onFlush: null,
    dependencies: {
      config: { ...require("../src/config"), livingUniverseEnabled: true,
        livingUniversePopulationSize: 1000, xEveEnabled: false, livingConflictEnabled: false,
        livingUniverseMiningBaselineFlushSystems: groupSystems },
      log,
      livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
      miningRuntimeState,
    },
    // The groups that actually carried seeded rows (a retry of a pending group carries none).
    nonEmptyGroups: () => calls.flushGroups.filter(group => group.length > 0),
  };
  return harness;
}

async function openWorld(dependencies, nowMs) {
  const runtimeModule = require(ROOT + "livingUniverseRuntime");
  const runtime = runtimeModule.createLivingUniverseRuntime(dependencies);
  await finishPendingSave(() => runtime.pass.open({ scenes: new Map() }, nowMs), {
    pendingErrors: [
      "LIVING_UNIVERSE_STARTUP_POPULATION_PENDING",
      "LIVING_UNIVERSE_STARTUP_SAVE_PENDING",
      "LIVING_UNIVERSE_STARTUP_MINING_PENDING",
    ],
  });
  return runtime;
}

test("(5) every seeded baseline is durable after a paced run that had one failed group (real mining rows)",
  { skip, timeout: 600_000 }, async () => {
    const database = require("../src/gameStore");
    const real = require("../src/services/mining/miningRuntimeState");
    const harness = createHarness({ groupSystems: 2, realMining: true });
    // The second paced group answers "still with the worker" without touching the store: its rows stay
    // dirty and the retry (a settle) must carry them, so the run ends all-durable exactly once.
    harness.flushPending.add(2);
    // R38 term (3): a dungeonRuntimeState batch submitted in the MIDDLE of the seeding. It is queued behind
    // this group's mining batch only (the runtime is waiting for that group's save), never the whole seeding.
    const fence = { aheadSystems: null, submitted: false, ack: null };
    harness.onFlush = (flushNumber, group) => {
      if (flushNumber !== 1) return;
      database.ensureTable("dungeonRuntimeState");
      assert.equal(database.write("dungeonRuntimeState", "/p5Fixture", { nextInstanceSequence: 1 }).success, true);
      fence.aheadSystems = group.length;
      const submitted = database.flushTableAsync("dungeonRuntimeState");
      fence.submitted = Boolean(submitted && submitted.success === true);
      fence.ack = database.waitForTableFlush("dungeonRuntimeState");
    };
    const runtimeModule = require(ROOT + "livingUniverseRuntime");
    runtimeModule.createLivingUniverseRuntime(harness.dependencies).machines.getCorporationStockLedger().clear();
    await openWorld(harness.dependencies, T1);
    assert.equal(fence.submitted, true, "the dungeon batch was submitted mid-seeding");
    await fence.ack;
    assert.ok(fence.aheadSystems <= 2,
      `the dungeon batch was queued behind ${fence.aheadSystems} mining system(s), not one group of 2`);
    const systems = [...new Set(harness.calls.seededSystems)];
    assert.ok(systems.length >= 4, `fixture: ${systems.length} duty system(s) seeded`);
    assert.ok(harness.calls.flushes >= 2, "the failed group was retried");
    assert.equal(database.flushTableSync(real.MINING_RUNTIME_TABLE).success, true);
    let persisted = 0;
    for (const systemID of systems) {
      const row = database.readPersisted(real.MINING_RUNTIME_TABLE, `/systems/${systemID}/entities`);
      assert.equal(row.success, true, `system ${systemID} is on disk`);
      const onDisk = Object.keys(row.data || {}).length;
      persisted += onDisk;
      assert.ok(onDisk >= harness.calls.rowsBySystem[systemID],
        `system ${systemID}: ${onDisk} row(s) on disk for ${harness.calls.rowsBySystem[systemID]} seeded`);
    }
    assert.ok(persisted >= harness.calls.seededRows,
      `persisted ${persisted} baseline(s) for ${harness.calls.seededRows} seeded`);
  });

let firstWorld = null;
async function firstWorldOpen() {
  if (firstWorld) return firstWorld;
  const harness = createHarness({ groupSystems: 2 });
  const runtimeModule = require(ROOT + "livingUniverseRuntime");
  runtimeModule.createLivingUniverseRuntime(harness.dependencies).machines.getCorporationStockLedger().clear();
  const runtime = await openWorld(harness.dependencies, T1);
  firstWorld = { harness, runtime };
  return firstWorld;
}

test("(1) paced seeding: one flush per group of systems, never one batch holding the whole world",
  { skip, timeout: 600_000 }, async () => {
    const { harness } = await firstWorldOpen();
    const systems = new Set(harness.calls.seededSystems);
    const groups = harness.nonEmptyGroups();
    assert.ok(systems.size >= 4, `fixture: the start-up seeded ${systems.size} duty system(s)`);
    for (const group of groups) {
      assert.ok(group.length <= 2, `a flush carried ${group.length} newly seeded system(s), cap 2: ${group.join(",")}`);
    }
    const expectedFlushes = Math.ceil(systems.size / 2);
    // RED on 38b369432: one flush holding all of them.
    assert.equal(groups.length, expectedFlushes,
      `${systems.size} systems in groups of 2 must be ${expectedFlushes} flushes, got ${groups.length}`);
    assert.equal(new Set(groups.flat()).size, systems.size, "every seeded system is in exactly one group");
    const seededLine = harness.lines.find(line => /mining baselines seeded:/.test(line));
    assert.ok(seededLine, harness.lines.join("\n"));
    assert.match(seededLine, /seeded: \d+ in \d+ flush\(es\), largest \d+ bytes/, seededLine);
  });

test("(2) G = 0 keeps the old single flush", { skip, timeout: 600_000 }, async () => {
  await firstWorldOpen();
  const harness = createHarness({ groupSystems: 0 });
  await openWorld(harness.dependencies, T1 + 30_000);
  const groups = harness.nonEmptyGroups();
  assert.equal(groups.length, 1, `one flush, got ${groups.length}`);
  assert.equal(groups[0].length, new Set(harness.calls.seededSystems).size,
    "the single flush carries every seeded system");
});

test("(3) a pending group save is waited for (a wait, not a refusal) and only that group is retried",
  { skip, timeout: 600_000 }, async () => {
    await firstWorldOpen();
    const harness = createHarness({ groupSystems: 2 });
    harness.flushPending.add(1);
    await openWorld(harness.dependencies, T1 + 45_000);
    const systems = new Set(harness.calls.seededSystems);
    assert.ok(systems.size >= 4, `fixture: ${systems.size} duty systems`);
    assert.ok(harness.calls.flushes >= 2, `the pending flush was retried (${harness.calls.flushes} flush calls)`);
    // The retry carries no rows: nothing new was seeded before the first group was saved.
    assert.equal(harness.calls.flushGroups[1].length, 0,
      `the retry re-seeded ${harness.calls.flushGroups[1].join(",")} before the pending group was durable`);
    assert.equal(harness.nonEmptyGroups().length, Math.ceil(systems.size / 2),
      "the first group is retried, not re-seeded, and the pacing is unchanged");
    assert.equal(harness.calls.seedsTotal, harness.calls.seededSystems.length,
      "no system was seeded twice across the retry");
  });

test("(4) a world whose baselines all exist seeds nothing and flushes nothing", { skip, timeout: 600_000 }, async () => {
  await firstWorldOpen();
  const harness = createHarness({ groupSystems: 2 });
  const zeroSeed = result => ({ success: true, data: { ...result.data, seededCount: 0, bytes: 0 } });
  const dependencies = {
    ...harness.dependencies,
    miningRuntimeState: {
      ...harness.dependencies.miningRuntimeState,
      ensurePersistedAsteroidBaselines: systemID =>
        zeroSeed(harness.dependencies.miningRuntimeState.ensurePersistedAsteroidBaselines(systemID)),
      ensurePersistedGeneratedResourceBaselines: systemID =>
        zeroSeed(harness.dependencies.miningRuntimeState.ensurePersistedGeneratedResourceBaselines(systemID)),
    },
  };
  await openWorld(dependencies, T1 + 60_000);
  assert.equal(harness.nonEmptyGroups().length, 0, "nothing seeded, so no flush");
  assert.equal(harness.calls.flushes, 0, "flushPersistedBaselines was not called");
});

// ---- term (1)+(4): a paced first boot saves the same rows a single flush saves, hashed in real child processes.
const stores = [];
test.after(() => {
  for (const storeRoot of stores) fs.rmSync(storeRoot, { recursive: true, force: true });
});
function spawnGenesis(extraEnv) {
  const env = { ...process.env, EVEJS_TEST_STORE_KEEP: "1", EVEJS_TEST_STORE_ISOLATED: "0",
    EVEJS_TEST_GENESIS_REAL_MINING: "1", EVEJS_TEST_GENESIS_POPULATION: "1000", ...extraEnv };
  delete env.EVEJS_TEST_STORE_ROOT;
  delete env.EVEJS_GAMESTORE_DATA_DIR;
  const result = spawnSync(process.execPath, ["--max-old-space-size=1536", path.join(__dirname, "fixtures/livingGenesisSlicedRun.js")],
    { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const line = result.stdout.trim().split("\n").findLast(text => text.startsWith("{"));
  const receipt = JSON.parse(line);
  if (receipt.storeRoot) stores.push(receipt.storeRoot);
  return receipt;
}

// W31: on a row-6 digest mismatch, name the exact differing fields instead of leaving two
// shas. Each child wrote the exact array it hashed (miningRowsDump.json in its own throwaway
// store) plus a per-field digest breakdown; this builds the field-level diff of both row
// sets. Proven by the diag run (wslot-p5diag2.log at an earlier commit): across both children only
// updatedAtMs differs, on exactly 20 of 6663 rows -- the moon-belt deposit baselines (10
// moon-belt duty systems x 2 rocks; 6663 - 6643 loop-seeded = 20), seeded OUTSIDE the paced
// baseline loop at REAL WALL CLOCK (moonBeltDeposits.js:130 -> moonBeltRuntime.js:34
// d.nowMs() = Date.now, wired at miningRuntimeState.js:2221; first reconcile during the
// genesis belt survey, livingUniverseRuntime.js:4316-4321). Moon-belt renewal counts real
// time by design (moonBeltDeposits.js:56-59) and the boot keep rule already ignores this
// field (miningRuntimeState.js:2397), so the row asserts the digest with EXACTLY updatedAtMs
// stripped (see the fixture); every other byte of every row is compared. The full-byte
// digest (updatedAtMs included) is reported below as a diagnostic: differing there is
// expected, not a failure. updatedAtMs is left out of the differing-fields line because it
// is already excluded from the asserted digest.
function miningRowsDiffMessage(single, paced) {
  const parts = [
    `single: ${String(single.miningLine)}`,
    `paced : ${String(paced.miningLine)}`,
    `world digest equal: ${single.digest === paced.digest ? "yes" : "no"} (LU state, not mining rows)`,
    `asserted digests (updatedAtMs stripped): single ${single.miningDigest} / paced ${paced.miningDigest}`,
    `full-byte digests (diagnostic only, expected to differ on moon-belt wall-clock stamps): ` +
      `single ${single.miningDigestFull} / paced ${paced.miningDigestFull}`,
  ];
  const sb = single.miningRowsBreakdown || null;
  const pb = paced.miningRowsBreakdown || null;
  if (!sb || !pb) {
    parts.push(`breakdown missing: single ${sb ? "present" : "absent"}, paced ${pb ? "present" : "absent"}`);
    return parts.join("\n");
  }
  parts.push(`rows: single ${sb.systems} system(s) / ${sb.entities} entit(ies); ` +
    `paced ${pb.systems} system(s) / ${pb.entities} entit(ies)`);
  parts.push(`updatedAtMs single: ${sb.updatedAtMsDistinctCount} distinct ${JSON.stringify(sb.updatedAtMsDistinct)}`);
  parts.push(`updatedAtMs paced : ${pb.updatedAtMsDistinctCount} distinct ${JSON.stringify(pb.updatedAtMsDistinct)}`);
  const fields = [...new Set([...Object.keys(sb.fieldDigests || {}), ...Object.keys(pb.fieldDigests || {})])]
    .filter((field) => field !== "updatedAtMs").sort();
  const differingFields = fields.filter((field) =>
    (sb.fieldDigests || {})[field] !== (pb.fieldDigests || {})[field]);
  parts.push(`differing field digests, updatedAtMs excluded as stripped (${differingFields.length} of ${fields.length}): ` +
    `${differingFields.join(", ") || "none"}`);
  const readDump = (breakdown) => {
    if (!breakdown.dumpPath) return { error: breakdown.dumpError || "no dump path" };
    try { return { rows: JSON.parse(fs.readFileSync(breakdown.dumpPath, "utf8")) }; }
    catch (error) { return { error: String((error && error.message) || error) }; }
  };
  const singleDump = readDump(sb);
  const pacedDump = readDump(pb);
  if (!singleDump.rows || !pacedDump.rows) {
    parts.push(`full dumps unreadable: single ${singleDump.error || "ok"}; paced ${pacedDump.error || "ok"}`);
    return parts.join("\n");
  }
  const singleBySystem = new Map(singleDump.rows);
  const pacedBySystem = new Map(pacedDump.rows);
  const systems = [...new Set([...singleBySystem.keys(), ...pacedBySystem.keys()])].sort();
  const onlySystems = (label, left, right) => {
    const only = [...left.keys()].filter((key) => !right.has(key));
    return only.length
      ? `${label} only: ${only.slice(0, 8).join(",")}${only.length > 8 ? ` (+${only.length - 8} more)` : ""}`
      : null;
  };
  parts.push(...[
    onlySystems("systems in single", singleBySystem, pacedBySystem),
    onlySystems("systems in paced", pacedBySystem, singleBySystem),
  ].filter(Boolean));
  const entitiesOf = (record) => (record && typeof record === "object" &&
    record.entities && typeof record.entities === "object" ? record.entities : {});
  const recordFieldsOf = (record) => (record && typeof record === "object"
    ? Object.keys(record).filter((field) => field !== "entities") : []);
  const capValue = (value) => {
    const text = String(value);
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  };
  const fieldDiffCounts = new Map();
  const samples = [];
  const noteDiff = (field, sample) => {
    fieldDiffCounts.set(field, (fieldDiffCounts.get(field) || 0) + 1);
    if (samples.length < 40) samples.push(sample);
  };
  let entitiesDiffering = 0;
  for (const systemID of systems) {
    const singleRecord = singleBySystem.get(systemID);
    const pacedRecord = pacedBySystem.get(systemID);
    if (singleRecord !== undefined && pacedRecord !== undefined) {
      for (const field of [...new Set([...recordFieldsOf(singleRecord), ...recordFieldsOf(pacedRecord)])]) {
        const leftValue = JSON.stringify((singleRecord || {})[field]);
        const rightValue = JSON.stringify((pacedRecord || {})[field]);
        if (leftValue !== rightValue) {
          noteDiff(`(system record field ${field})`,
            `S=${systemID} ${field}: single ${capValue(leftValue)} / paced ${capValue(rightValue)}`);
        }
      }
    }
    const singleEntities = entitiesOf(singleRecord);
    const pacedEntities = entitiesOf(pacedRecord);
    for (const entityID of [...new Set([...Object.keys(singleEntities), ...Object.keys(pacedEntities)])]) {
      const left = singleEntities[entityID];
      const right = pacedEntities[entityID];
      if (left === undefined || right === undefined) {
        entitiesDiffering += 1;
        noteDiff("(entity present in one run only)",
          `S=${systemID} E=${entityID}: ${left === undefined ? "paced only" : "single only"}`);
        continue;
      }
      let entityDiffers = false;
      for (const field of [...new Set([...Object.keys(left || {}), ...Object.keys(right || {})])]) {
        const leftValue = JSON.stringify((left || {})[field]);
        const rightValue = JSON.stringify((right || {})[field]);
        if (leftValue !== rightValue) {
          entityDiffers = true;
          noteDiff(field, `S=${systemID} E=${entityID} ${field}: single ${capValue(leftValue)} / paced ${capValue(rightValue)}`);
        }
      }
      if (entityDiffers) entitiesDiffering += 1;
    }
  }
  const histogram = [...fieldDiffCounts.entries()].sort((a, b) => b[1] - a[1])
    .map(([field, count]) => `${field}=${count}`).join(", ");
  parts.push(`differing entities: ${entitiesDiffering}; per-field diff counts: ${histogram || "none"}`);
  parts.push(...samples);
  if (fieldDiffCounts.size > 0 && samples.length >= 40) {
    parts.push(`… sample list cut at 40; the per-field counts above are complete`);
  }
  parts.push(`full dumps: single ${sb.dumpPath || "none"} / paced ${pb.dumpPath || "none"} ` +
    `(deleted with the throwaway stores by this file's after hook)`);
  return parts.join("\n");
}

test("(6) a paced first boot saves byte-identical mining rows to one flush (real mining, two fresh worlds)",
  { skip, timeout: 900_000 }, () => {
    const single = spawnGenesis({ EVEJS_TEST_GENESIS_MINING_FLUSH_SYSTEMS: "0" });
    const paced = spawnGenesis({ EVEJS_TEST_GENESIS_MINING_FLUSH_SYSTEMS: "2" });
    assert.ok(single.miningDigest && paced.miningDigest, "both runs hashed the persisted mining baselines");
    assert.match(String(single.miningLine), /mining baselines seeded: (?!0 )\d+ in 1 flush\(es\)/, String(single.miningLine));
    assert.match(String(paced.miningLine), /mining baselines seeded: (?!0 )\d+ in ([2-9]|[1-9]\d+) flush\(es\)/, String(paced.miningLine));
    // COORD FINAL DECISION (cb49e4db, on TO diag wslot-p5diag2.log @22500342f): the row also
    // asserts the equal row/entity counts (48 systems / 6663 entities at the diag).
    assert.ok(single.miningRowsBreakdown && paced.miningRowsBreakdown,
      "both runs reported their mining row counts (breakdown missing)");
    assert.equal(single.miningRowsBreakdown.systems, paced.miningRowsBreakdown.systems,
      `same system row count: single ${single.miningRowsBreakdown && single.miningRowsBreakdown.systems} / ` +
      `paced ${paced.miningRowsBreakdown && paced.miningRowsBreakdown.systems}`);
    assert.equal(single.miningRowsBreakdown.entities, paced.miningRowsBreakdown.entities,
      `same entity row count: single ${single.miningRowsBreakdown && single.miningRowsBreakdown.entities} / ` +
      `paced ${paced.miningRowsBreakdown && paced.miningRowsBreakdown.entities}`);
    // W31 strip, applied with the dump as proof (wslot-p5diag2.log at an earlier commit): of 17 row
    // fields ONLY updatedAtMs differed between the two flush modes -- 20 of 6663 rows, the
    // moon-belt deposit baselines seeded outside the paced loop at real wall clock
    // (moonBeltDeposits.js:130 -> moonBeltRuntime.js:34 -> miningRuntimeState.js:2221) --
    // with every other field digest, the row counts (48 systems / 6663 entities) and the LU
    // world digests equal. So the asserted digest strips exactly updatedAtMs (the boot keep
    // rule already ignores it, miningRuntimeState.js:2397; W5's accepted design caveat:
    // "the only field that differs by boot"); everything else stays byte-exact.
    if (paced.miningDigest !== single.miningDigest) {
      assert.equal(paced.miningDigest, single.miningDigest, miningRowsDiffMessage(single, paced));
    }
  });
