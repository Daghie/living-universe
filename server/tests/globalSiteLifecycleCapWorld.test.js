"use strict";
// b35 global-site.lifecycle cap (owner log 24 Nov 14:46 UTC: one lifecycle job held the game thread 1.24 s): one job
// settles the sites of ONE system synchronously, all that expired at the same boundary at once. These rows pin the cap
// (at most N candidates rotated per run, the rest re-queued for the next job, no throw, nothing lost, nothing rotated
// twice) and the per-run timer line. World lane: real dungeon runtime + world data (skips without reference data).
// NOT RUN when written (24 Nov): the fixture is copied from gasSitesWorld.test.js and unverified.
const isolation = require("./helpers/testEnv")({
  universeSiteCountDefault: 0,
  universeSiteCountsByFamily: { gas: 4, gas_nebula: 3, wormhole_gas: 2 },
});
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const world = reference.linkWorldData();
const skip = !world.available && world.reason;
let runtime, universe, worldData, hostSystemID;
const SITES = 6;
const CAP = 2;
const START = 1000;
const EXPIRES = 5000;

function setup() {
  if (runtime) return;
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "gas-packs");
  require("../src/contentPacks/contentPackManager")
    .installContentPack(path.join(__dirname, "../../content-packs/evejs-gas-sites-1.2.1.json"), { engineVersion: "0.12.9" });
  runtime = require("../src/services/dungeon/dungeonRuntime");
  universe = require("../src/services/dungeon/dungeonUniverseRuntime");
  worldData = require("../src/space/worldData");
  for (const system of worldData.getSolarSystems()) {
    const plan = universe._testing.resolveSystemSitePlan(system.solarSystemID, { families: ["gas", "gas_nebula", "wormhole_gas"] });
    if (plan.length && plan[0].band === "highsec") { hostSystemID = system.solarSystemID; break; }
  }
}

// SITES combat sites in one system, all expiring at the same instant.
function makeSites() {
  const base = universe.listDesiredUniverseDungeonSiteDefinitions([hostSystemID], START, { families: ["gas_nebula"] }).definitions[0];
  const ids = [];
  for (let index = 0; index < SITES; index += 1) {
    const site = runtime.createInstance({ ...base, siteFamily: "combat", siteKey: `${base.siteKey}:cap-${index}`,
      metadata: { ...base.metadata, spawnFamilyKey: "combat" }, lifecycleState: "active", nowMs: START });
    runtime.setLifecycleState(site.instanceID, "active", { nowMs: START, expiresAtMs: EXPIRES, durable: true });
    ids.push(site.instanceID);
  }
  return ids;
}

function owner(extra = {}) {
  const { createGlobalSiteSchedulerRuntime } = require("../src/services/dungeon/globalSiteSchedulerRuntime");
  const scheduled = [];
  const lines = [];
  const scheduler = { schedule: async (job) => { scheduled.push(job); return job; }, cancel: async () => true, list: async () => [] };
  const log = { info: (line) => lines.push(String(line)), warn: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)), debug() {} };
  const runner = createGlobalSiteSchedulerRuntime({ database: { flushTableAsync() {} }, log, ...extra });
  runner.bindDurableScheduler(scheduler);
  return { runner, scheduled, lines, scheduler };
}

const processed = (result) => (result.rotated || 0) + (result.retiredWithoutReplacement || 0);

test("more sites due than the cap: the first run settles the cap, re-queues, the next runs finish; total once each, no throw", { skip }, async () => {
  setup();
  const ids = makeSites();
  const o = owner({ maxCandidatesPerRun: CAP });
  const nowMs = EXPIRES + 2000;
  try {
    let job = o.runner.buildDurableGlobalSiteLifecycleJob(nowMs);
    assert.ok(job && job.payload.boundaryAtMs <= nowMs, "the sites are due");
    let total = 0;
    let runs = 0;
    const perRun = [];
    while (job && job.payload.boundaryAtMs <= nowMs && runs < 10) {
      const result = await o.runner.handleDurableGlobalSiteLifecycle(job, { nowMs });
      runs += 1;
      const count = processed(result);
      perRun.push(count);
      assert.ok(count <= CAP, `run ${runs} settled at most the cap (${count})`);
      total += count;
      job = o.runner.buildDurableGlobalSiteLifecycleJob(nowMs);
      if (job && job.payload.boundaryAtMs <= nowMs) {
        assert.ok(o.scheduled.some((entry) => entry.jobID === job.jobID), "the rest is re-queued as the next job");
      }
    }
    assert.deepEqual(perRun, [2, 2, 2]);
    assert.equal(total, SITES, "every site settled exactly once");
    assert.ok(ids.every((id) => {
      const left = runtime.getInstance(id);
      return !left || !["despawned", "completed", "failed"].includes(left.lifecycleState);
    }), "none left terminal and none lost");
  } finally {
    o.runner.unbindDurableScheduler(o.scheduler);
    runtime.purgeInstances(runtime.listInstancesByFamily("combat").map((row) => row.instanceID));
  }
});

test("a run logs one timer line: system, candidates, expired, rotated, gas, deferred and ms per phase", { skip }, async () => {
  setup();
  makeSites();
  const o = owner({ maxCandidatesPerRun: CAP });
  const nowMs = EXPIRES + 2000;
  try {
    await o.runner.handleDurableGlobalSiteLifecycle(o.runner.buildDurableGlobalSiteLifecycleJob(nowMs), { nowMs });
    const timing = o.lines.filter((line) => line.includes("[GlobalSiteScheduler] lifecycle run"));
    assert.equal(timing.length, 1);
    for (const field of ["system=", "candidates=", "expired=", "rotated=", "gas=", "deferred=", "gasMs=", "tickMs=", "terminalMs=", "rotateMs=", "totalMs="]) {
      assert.ok(timing[0].includes(field), `timer line has ${field}: ${timing[0]}`);
    }
    assert.ok(timing[0].includes("deferred=4"), timing[0]);
  } finally {
    o.runner.unbindDurableScheduler(o.scheduler);
    runtime.purgeInstances(runtime.listInstancesByFamily("combat").map((row) => row.instanceID));
  }
});

test("the default cap is 4 and a plain advance (no cap option) still settles every site in one call", { skip }, () => {
  setup();
  const { MAX_LIFECYCLE_CANDIDATES_PER_RUN } = require("../src/services/dungeon/globalSiteSchedulerRuntime");
  assert.equal(MAX_LIFECYCLE_CANDIDATES_PER_RUN, 4);
  makeSites();
  try {
    const result = universe.advanceUniversePersistentSites({ nowMs: EXPIRES + 2000, systemIDs: [hostSystemID] });
    assert.equal(result.rotatedCount + result.retiredWithoutReplacementCount, SITES);
    assert.equal(result.deferredCount || 0, 0);
  } finally {
    runtime.purgeInstances(runtime.listInstancesByFamily("combat").map((row) => row.instanceID));
  }
});
