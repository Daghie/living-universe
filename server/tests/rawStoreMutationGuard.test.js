"use strict";

// The raw-mutation guard.
//
// Every runtime owner module mutates the gameStore through an ownership
// repository (gameStore/tableRepository.js), which is the seam that checks the
// domain owns the table. A module that writes, removes, or ensures a table on
// the raw gameStore module bypasses that check, and until 2026-09-04 fifty-four
// of them did. This test is the ratchet: the scanner under
// server/scripts/Ownership lists every raw mutator under server/src, and the
// allowlist below names the ones that are allowed to stay, each with the reason
// it cannot use the repository yet. Adding a name here is a deliberate act;
// removing one when its migration lands is how the list reaches zero.
//
// Port 261223.2: nine modules are stock's own files again (owner: new stock code is
// taken as it is), and stock writes the raw store. Their writes are pinned one by one
// in STOCK_RAW_WRITES below, with the domain that owns the table: a new raw write in
// one of them, or a write to another domain's table, is red as before.
//
// Pure static analysis: nothing here opens a database, so it runs in the fast
// lane on a bare checkout.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const scanner = require(path.join(repoRoot, "server/scripts/Ownership/scan-table-access"));
const ownership = require(path.join(repoRoot, "server/src/gameStore/tableOwnership"));

// Modules still permitted to mutate the raw store. Keys are paths relative to
// server/src with forward slashes; values are the reason, which the failure
// message repeats so a reader knows what removing the entry would take.
const STOCK_261223 = "stock 261223.2 file, stock's own raw writes; each one is pinned in STOCK_RAW_WRITES. ";
const ALLOWLIST = Object.freeze({
  "services/account/walletAuthorityOwnerState.js":
    STOCK_261223 + "LU adds only a require of its receipt trim and its command barrier.",
  "services/agent/missionRewardSettlementState.js":
    STOCK_261223 + "LU adds only the save step behind the write (_secondary/tableSaveFence.js).",
  "services/character/characterDeletionRuntime.js":
    STOCK_261223 + "Stock's purge of a deleted character's rows in other domains' tables; LU adds one save at the end " +
    "(_secondary/characterDeletionFence.js).",
  "services/contracts/contractSettlementState.js":
    STOCK_261223 + "LU adds the save step and one more write of the same table: the rows put back when the save fails.",
  "services/dailyGoals/dailyGoalsState.js":
    STOCK_261223 + "LU adds only the save step behind the write.",
  "services/industry/industryRuntimeState.js":
    STOCK_261223 + "One write for the industry tables that have no split store; LU's split stores go through " +
    "gameStore/runtimeStoreDeclarations.js.",
  "services/planet/planetaryCustomsSettlementState.js":
    STOCK_261223 + "LU adds only the save step behind the write.",
  "services/scheduler/durableSchedulerProcess.worker.js":
    STOCK_261223 + "LU wraps the same two calls so that a refused save stops the scheduler (guard.storeCall).",
  "services/skills/expertSystems/expertSystemState.js":
    STOCK_261223 + "LU adds only the save step behind the write.",
  // Stock EveJS 261126.2 modules carried verbatim (port): stock has no ownership repository either, and these call the
  // raw store. They come off this list when migrated to createTableRepository(<domain>).
  "services/account/walletMarketTransactionRetention.js":
    "stock 261126.2 boot prune of expired wallet market transactions: write(walletAuthorityState) on the raw store, " +
    "run once from the wallet authority process onStart.",
  "services/character/ownerGroupManagerService.js":
    "stock 261126.2 owner-group audit trail: ensureTable/write/remove of `accessGroupAudit` on the raw store.",
  "services/faction/organizationEnlistment.js":
    "stock 261126.2 faction-warfare organization enlistment: raw write + flushTableSync of its table (FW is stock-only).",
  "services/industry/industryInstallSettlementState.js":
    "stock 261126.2 industry install settlements: ensureTable/write/remove of `industryInstallSettlements` through the raw " +
    "gameStore (durableRootStore wraps the same store; R23 correction 28 Nov).",
  "services/structure/structureState.js":
    "seeds the STATIC `structureTypes` table (owned by the SDE, not this domain) on a " +
    "store the database builder never wrote one for; guarded on tableExists and " +
    "tolerant of a reader role.",
  // Stock EveJS 261108.1 code, carried verbatim. Stock has no ownership
  // repository, so its new durable-outbox writers call the raw store; they come
  // off this list when they are migrated to createTableRepository(<domain>).
  "services/corporation/allianceAffiliationSettlement.js":
    "stock 261108.1 alliance affiliation journal: writes its obligation rows into the " +
    "`alliances` table (service:corporation) through the raw store, then flushes.",
  "services/incursion/incursionLifecycleStore.js":
    "stock 261108.1 incursion lifecycle store: ensureTable + write of `incursionLifecycle` " +
    "on the raw store.",
  "services/incursion/incursionRewardStore.js":
    "stock 261108.1 incursion reward replay store: ensureTable/remove/write of " +
    "`incursionReplay` on the raw store.",
  "services/inventory/incursionCombatOutcomes.js":
    "stock 261108.1 incursion combat-outcome carrier: acknowledges receipts it reads back " +
    "out of `npcEntities` (the items half goes through itemStore) with a raw write + flush.",
  "space/npc/incursionDeathWrecks.js":
    "stock 261108.1 incursion death-wreck outbox: marks `npcEntities/incursionOutcomes/*` " +
    "published on the raw store after the wreck tables are flushed.",
  "space/npc/nativeNpcService.js":
    "stock 261108.1 incursion outcome / native ability-state / logistics persistence " +
    "(the block that requires ../../gameStore inside each function): five raw whole-root " +
    "writes of `npcEntities`, verbatim from stock. LU's own npcEntities writes in this file " +
    "go through nativeNpcStore's in-space repository; do not add new raw writes here.",
});

// Every raw mutation the nine stock 261223.2 files make, and the domain that owns those tables (null: the table
// name is in a variable; stock's purge reaches other domains on purpose). The repository used to check this at run time.
const STOCK_RAW_WRITES = Object.freeze({
  "services/account/walletAuthorityOwnerState.js": ["service:account",
    "ensureTable(walletAuthorityState)", "ensureTable(walletAuthorityState)", "write(walletAuthorityState)"],
  "services/agent/missionRewardSettlementState.js": ["service:agent",
    "ensureTable(missionRewardSettlements)", "ensureTable(missionRewardSettlements)", "ensureTable(missionRewardSettlements)",
    "ensureTable(missionRewardSettlements)", "write(missionRewardSettlements)"],
  "services/character/characterDeletionRuntime.js": [null, "remove(tableName)", "write(tableName)"],
  "services/contracts/contractSettlementState.js": ["service:contracts",
    "ensureTable(contractSettlements)", "ensureTable(contractSettlements)", "write(contractSettlements)", "write(contractSettlements)"],
  "services/dailyGoals/dailyGoalsState.js": ["service:dailyGoals", "write(dailyGoals)"],
  "services/industry/industryRuntimeState.js": [null, "write(tableName)"],
  "services/planet/planetaryCustomsSettlementState.js": ["service:planet",
    "ensureTable(planetaryCustomsSettlements)", "ensureTable(planetaryCustomsSettlements)",
    "ensureTable(planetaryCustomsSettlements)", "write(planetaryCustomsSettlements)"],
  "services/scheduler/durableSchedulerProcess.worker.js": ["service:scheduler",
    "ensureTable(scheduledJobs)", "ensureTable(scheduledJobs)", "remove(scheduledJobs)", "write(scheduledJobs)"],
  "services/skills/expertSystems/expertSystemState.js": ["service:skills", "write(characterExpertSystems)"],
});

// The store's own internals are the implementation, not callers of it.
const STORE_INTERNALS = /^gameStore\//;

const reports = scanner.scan().filter((report) => !STORE_INTERNALS.test(report.module));

test("no module outside the allowlist mutates the raw gameStore", () => {
  const offenders = reports
    .filter((report) => !Object.prototype.hasOwnProperty.call(ALLOWLIST, report.module))
    .map((report) => {
      const calls = report.calls
        .map((call) => `${call.op}(${call.table || call.expr}) at line ${call.line}`)
        .join(", ");
      return `${report.module}: ${calls}`;
    });
  assert.deepEqual(
    offenders,
    [],
    "raw gameStore mutations outside the allowlist. Route them through " +
      "createTableRepository(<domain>) from gameStore/tableRepository.js, or add the " +
      `module to ALLOWLIST with its reason:\n  ${offenders.join("\n  ")}`,
  );
});

test("the stock 261223.2 files make exactly their pinned raw writes, each to a table of their own domain", () => {
  for (const [module, [domain, ...pinned]] of Object.entries(STOCK_RAW_WRITES)) {
    const calls = reports.find((report) => report.module === module)?.calls || [];
    assert.deepEqual(
      calls.map((call) => `${call.op}(${call.table || call.expr})`).sort(),
      pinned,
      `${module}: a raw write came or went; a new one belongs in createTableRepository(<domain>)`,
    );
    if (!domain) continue;
    for (const call of calls) {
      assert.equal(ownership.getTableOwnership(call.table)?.domain, domain, `${module} ${call.op}(${call.table})`);
    }
  }
});

test("every allowlisted module still needs the exemption", () => {
  // An entry that no longer matches a raw mutator is a stale exemption, and a
  // stale exemption is how the next bypass gets grandfathered in.
  const stillRaw = new Set(reports.map((report) => report.module));
  const stale = Object.keys(ALLOWLIST).filter((module) => !stillRaw.has(module));
  assert.deepEqual(
    stale,
    [],
    `allowlist entries whose module no longer mutates the raw store -- remove them: ${stale.join(", ")}`,
  );
});

test("every table the scanner resolves is classified in the ownership map", () => {
  // The scanner attributes a table wherever the first argument is a literal or
  // a same-file constant. A resolved name the map has never heard of is a
  // table nobody owns, which the repository would refuse -- so it is caught
  // here, before anyone migrates the module and finds out at runtime.
  const unclassified = [];
  for (const report of reports) {
    for (const call of report.calls) {
      if (call.table && !ownership.isClassified(call.table)) {
        unclassified.push(`${report.module}:${call.line} ${call.op}(${call.table})`);
      }
    }
  }
  assert.deepEqual(unclassified, []);
});

test("the scanner resolves literal, constant and frozen-object table names", () => {
  const source = [
    'const TABLE = "mail";',
    'const T = Object.freeze({ MAIL: "mail" });',
  ].join("\n");
  assert.equal(scanner.resolveTable('"mail"', source), "mail");
  assert.equal(scanner.resolveTable("TABLE", source), "mail");
  assert.equal(scanner.resolveTable("T.MAIL", source), "mail");
  assert.equal(scanner.resolveTable("tableName", source), null);
});
