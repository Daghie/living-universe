"use strict";

// Boot industry reconcile. Stock EveJS called reconcileDurableIndustryJob and
// pauseInstalledStructureJobWhenServiceIsOffline for every row of the industry
// jobs table at boot, and each call clones the whole table, so a world with
// thousands of delivered jobs held the main thread for minutes. LU skips rows
// neither call can act on and yields between rows.
//
// Equivalence: industryRuntimeState.js needs a whole game store to load, so
// the reconcile functions are cut out of its text and run in a sandbox over a
// fake jobs table. The stock behaviour is the same text with the skip check
// answering "do not skip" and the yield budget unreachable; both runs must
// leave the same table, scheduler calls, notifications and results.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const FILE = path.join(__dirname, "..", "src", "services", "industry", "industryRuntimeState.js");

const STATUS = { UNSUBMITTED: 0, INSTALLED: 1, PAUSED: 2, READY: 3, COMPLETED: 100, DELIVERED: 101, CANCELLED: 102, REVERTED: 103 };

// The file's text with the skip check and the yield switched off: what the
// reconcile did before the skip and yield existed.
function withoutSkip(text) {
  const open = "function reconcileCannotActOnJob(jobID) {";
  assert.equal(text.split(open).length - 1, 1);
  return text.replace(open, open + "\n  return false;").replace("const RECONCILE_YIELD_MS = 25;", "const RECONCILE_YIELD_MS = 1e12;");
}

function grab(text, name) {
  const start = text.search(new RegExp(`(async )?function ${name}\\(`));
  assert.ok(start >= 0, `${name} not found`);
  const open = text.indexOf("{", text.indexOf(")", start));
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    if (text[at] === "{") depth += 1;
    else if (text[at] === "}" && (depth -= 1) === 0) return text.slice(start, at + 1);
  }
  throw new Error("unbalanced braces");
}

const FUNCTIONS = [
  "toInt", "normalizeBigIntLike", "normalizeIndustryFileTime", "serializeIndustryFileTime",
  "normalizeIndustryJobRecord", "readTable", "readTableView", "readJobsView", "writeTable",
  "ensureJobsTable", "persistJobsTable", "buildDurableIndustryJobID", "buildDurableIndustryJob",
  "reconcileDurableIndustryJob", "pauseInstalledStructureJobWhenServiceIsOffline", "bindDurableScheduler",
  "reconcileStarbaseFacilityIndustryJobs", "reconcileDurableIndustryJobs",
  "reconcileCannotActOnJob", "reconcileYield",
];

// A world of structures, POS arrays and a jobs table; `opts.frozenNow` pins
// Date.now so readiness due times compare equal across runs.
function sandboxFor(text, world, opts = {}) {
  const yieldConst = (text.match(/const RECONCILE_YIELD_MS = [\w.]+;/) || [""])[0];
  assert.ok(yieldConst, "yield budget constant");
  const code = [
    opts.frozenNow ? `Date.now = () => ${opts.frozenNow};` : "",
    "const JOB_ID_START = 970000000000000;",
    'const DURABLE_READY_JOB_TYPE = "industry-job.ready";',
    'const DURABLE_READY_JOB_PREFIX = "industry-job:";',
    "const FILETIME_EPOCH_OFFSET = 116444736000000000n;",
    "const FILETIME_TICKS_PER_MILLISECOND = 10000n;",
    "const LEGACY_UNIX_MS_MAX = 9999999999999n;",
    'const INDUSTRY_JOBS_TABLE = "industryJobs";',
    // The jobs table is a runtime store in the game; here it is the plain database path.
    "const runtimeStores = new Map();",
    "let durableScheduler = null;",
    "let durableSchedulerGeneration = 0;",
    "const durableJobIDs = new Map();",
    "const durableScheduleLanes = new Map();",
    yieldConst,
    ...FUNCTIONS.map((name) => grab(text, name)),
    "({ bindDurableScheduler, reconcileDurableIndustryJobs, reconcileStarbaseFacilityIndustryJobs, durableJobIDs });",
  ].join("\n");
  const events = [];
  const counts = { tableClones: 0 };
  const store = { industryJobs: JSON.parse(JSON.stringify(world.table)) };
  const sandbox = {
    setImmediate,
    INDUSTRY_STATUS: STATUS,
    NOTIFICATION_TYPE: { STRUCTURES_JOBS_PAUSED: 9001 },
    log: { info: (line) => events.push(["info", line]), warn: (line) => events.push(["warn", line]) },
    database: {
      read: (table) => (store[table] ? { success: true, data: store[table] } : { success: false, data: null }),
      write: (table, _path, payload) => {
        store[table] = JSON.parse(JSON.stringify(payload));
        events.push(["write", table]);
        return { success: true };
      },
    },
    cloneValue: (value) => {
      if (value === store.industryJobs) counts.tableClones += 1;
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    },
    currentFileTime: () => 134000000000000000n,
    structureState: { getStructureByID: (id) => world.structures[id] || null },
    structureHasOnlineService: (structure) => structure.online === true,
    resolveIndustryStructureServiceID: () => 35878,
    starbaseIndustry: {
      getArrayContext: (facilityID) => world.arrays[facilityID] || null,
      reconcileAssemblyJobs: (facilityID) => {
        events.push(["posReconcile", facilityID]);
        return { success: true };
      },
    },
    // Legacy rows without blueprintInventoryFlagID: a read-only location lookup.
    resolveIndustryLocationFlagID: (_locationID, _ownerID, flagID) => flagID,
    reconcileIndustrySourceSettlements: () => ({ recovered: 0, unresolved: 0 }),
    // EveJS 261223.2 starts its receipt clean-up in this pass and does not wait for it. The clean-up itself reads
    // the item store and has its own rows (portMoneyReceiptSweeps.test.js); here only that each pass starts it.
    sweepFinishedJobDeliveryReceipts: () => {
      events.push(["receiptSweep"]);
      return Promise.resolve({ removed: 0, complete: true });
    },
    notifyIndustryJob: (job) => events.push(["notify", job.jobID, job.status]),
    createIndustryJobStructureNotification: (job, type) => events.push(["structureNotification", job.jobID, type]),
  };
  const api = vm.runInNewContext(code, sandbox);
  const scheduler = {
    schedule: async (job) => {
      if (opts.busyScheduleMs) {
        const until = performance.now() + opts.busyScheduleMs;
        while (performance.now() < until);
      }
      events.push(["schedule", job.jobID, job.dueAtMs, JSON.stringify(job.payload)]);
    },
    cancel: async (jobID) => events.push(["cancel", jobID]),
  };
  api.bindDurableScheduler(scheduler);
  return { api, events, counts, store, setTable: (table) => { store.industryJobs = JSON.parse(JSON.stringify(table)); } };
}

// Delivered, cancelled, ready, paused and pending rows next to active ones at a
// structure (service online / offline), at a station, and at two POS arrays
// (online / offline), each array also holding delivered jobs.
function fakeWorld() {
  const end = (offsetMs) => String(134000000000000000n + BigInt(offsetMs) * 10000n);
  const job = (n, fields) => ({
    jobID: 970000000000000 + n, ownerID: 90000001, installerID: 90000001, activityID: 1,
    productTypeID: 587, blueprintTypeID: 681, facilityID: 60003760, startDate: end(-3600000), endDate: end(3600000),
    ...fields,
  });
  const rows = [
    job(1, { status: STATUS.DELIVERED, facilityID: 1035000000001 }),
    job(2, { status: STATUS.DELIVERED }),
    job(3, { status: STATUS.CANCELLED }),
    job(4, { status: STATUS.READY, endDate: end(-60000) }),
    job(5, { status: STATUS.PAUSED, facilityID: 1035000000002, pauseDate: end(-60000) }),
    job(6, { status: STATUS.INSTALLED, facilityID: 1035000000001 }), // service online: scheduled
    job(7, { status: STATUS.INSTALLED, facilityID: 1035000000002 }), // service offline: paused
    job(8, { status: STATUS.INSTALLED }), // station: scheduled
    job(9, { status: STATUS.INSTALLED, installationPending: true }),
    job(10, { status: STATUS.REVERTED }),
    job(11, { status: STATUS.COMPLETED }),
    job(12, { status: STATUS.INSTALLED, starbaseTowerID: 1000000000101, facilityID: 1000000000111 }), // POS online
    job(13, { status: STATUS.DELIVERED, starbaseTowerID: 1000000000101, facilityID: 1000000000111 }),
    job(14, { status: STATUS.INSTALLED, starbaseTowerID: 1000000000201, facilityID: 1000000000211 }), // POS offline
    job(15, { status: STATUS.DELIVERED, starbaseTowerID: 1000000000201, facilityID: 1000000000211 }),
    job(16, { status: STATUS.DELIVERED, starbaseTowerID: 1000000000301, facilityID: 1000000000311 }), // finished POS only
    job(17, { status: STATUS.INSTALLED, endDate: end(-60000) }), // due already
    // Legacy rows (blueprintLocationFlagID only), finished and active.
    job(18, { status: STATUS.DELIVERED, blueprintLocationFlagID: 4, blueprintLocationID: 60003760 }),
    job(19, { status: STATUS.INSTALLED, blueprintLocationFlagID: 4, blueprintLocationID: 60003760 }),
  ];
  for (let n = 100; n < 400; n += 1) rows.push(job(n, { status: STATUS.DELIVERED }));
  return {
    table: {
      _meta: { version: 1, nextJobID: 970000000000400 },
      jobs: Object.fromEntries(rows.map((row) => [String(row.jobID), row])),
    },
    structures: {
      1035000000001: { structureID: 1035000000001, online: true },
      1035000000002: { structureID: 1035000000002, online: false },
    },
    arrays: { 1000000000111: { online: true }, 1000000000211: { online: false } },
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v)));
}

async function runPass(text, world, mutate) {
  const box = sandboxFor(text, world, { frozenNow: 1_800_000_000_000 });
  const first = plain(await box.api.reconcileDurableIndustryJobs());
  // A second boot-style pass after jobs moved on: one scheduled job was
  // delivered (its readiness job must be cancelled), one was cancelled.
  if (mutate) mutate(box);
  const second = plain(await box.api.reconcileDurableIndustryJobs());
  const table = plain(box.store.industryJobs);
  delete table._meta.lastUpdatedAt; // wall-clock write time
  return {
    first,
    second,
    table,
    events: box.events.filter(([kind]) => kind !== "info"),
    infos: box.events.filter(([kind]) => kind === "info").map(([, line]) => line),
    durable: plain([...box.api.durableJobIDs.entries()]),
    clones: box.counts.tableClones,
  };
}

function mutateAfterFirstPass(box) {
  const table = plain(box.store.industryJobs);
  table.jobs["970000000000006"].status = STATUS.DELIVERED;
  table.jobs["970000000000008"].status = STATUS.CANCELLED;
  box.setTable(table);
}


test("the reconcile functions are present in the source", () => {
  const raw = fs.readFileSync(FILE, "utf8");
  for (const name of FUNCTIONS) assert.doesNotThrow(() => grab(raw, name), name);
});

test("reconcile with the skip leaves the same table, scheduler calls, notifications and results as without it", async () => {
  const raw = fs.readFileSync(FILE, "utf8");
  const world = fakeWorld();
  const stock = await runPass(withoutSkip(raw), world, mutateAfterFirstPass);
  const patched = await runPass(raw, world, mutateAfterFirstPass);

  assert.deepEqual(patched.first, stock.first);
  assert.deepEqual(patched.second, stock.second);
  assert.deepEqual(patched.table, stock.table);
  assert.deepEqual(patched.events, stock.events);
  assert.deepEqual(patched.durable, stock.durable);

  // The fixture exercises what it claims to.
  const kinds = stock.events.map((event) => event[0] + ":" + event[1]);
  assert.ok(stock.first.scheduled >= 3 && stock.first.paused >= 2, JSON.stringify(stock.first));
  assert.ok(kinds.includes("cancel:industry-job:970000000000006:" + world.table.jobs["970000000000006"].endDate),
    "a delivered job's recorded readiness job is cancelled on the next pass");
  assert.ok(kinds.includes("structureNotification:970000000000007"), "offline structure service pauses its job");
  assert.equal(patched.events.filter(([kind]) => kind === "receiptSweep").length, 2, "each pass starts stock's receipt clean-up once");
  assert.ok(kinds.includes("posReconcile:1000000000111") && kinds.includes("posReconcile:1000000000211"));
  assert.equal(stock.table.jobs["970000000000014"].status, STATUS.PAUSED, "offline POS array pauses its job");
  assert.equal(stock.table.jobs["970000000000009"].status, STATUS.INSTALLED, "pending installation is untouched");

  // Port 261126.2: stock now reads the row through readJobsView() in reconcileDurableIndustryJob ("a whole-table clone here
  // made boot quadratic"), so the stock run no longer clones the table once per job and the old "10x fewer clones" claim
  // is gone with the problem (VERIFIED: git show stock-261126.2 industryRuntimeState.js, reconcileDurableIndustryJob).
  // What stays true, and is asserted: LU's skip never clones MORE than the stock calls do, and it skips the rows it says it does.
  assert.ok(patched.clones <= stock.clones, `clones stock=${stock.clones} patched=${patched.clones}`);
  assert.match(patched.infos[0], /boot reconcile: \d+ of \d+ job\(s\) skipped/);
});

test("a long pass yields to the event loop between rows; without the yield it holds it throughout", async () => {
  const raw = fs.readFileSync(FILE, "utf8");
  const world = fakeWorld();
  // Each scheduled job holds the thread for 30 ms, past the 25 ms budget.
  const firedDuring = async (text) => {
    const box = sandboxFor(text, world, { busyScheduleMs: 30 });
    let fired = false;
    setImmediate(() => {
      fired = true;
    });
    await box.api.reconcileDurableIndustryJobs();
    const duringPass = fired;
    await new Promise((resolve) => setImmediate(resolve));
    return duringPass;
  };
  assert.equal(await firedDuring(withoutSkip(raw)), false, "its awaits are microtasks");
  assert.equal(await firedDuring(raw), true);
});
