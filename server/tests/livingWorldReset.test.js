"use strict";

// The NPC world reset, tested where it is dangerous.
//
// The workflow's whole value is in what it refuses, so most of these cases
// assert a blocker rather than a result. The one that matters most is the
// ambiguity gate: a record that is neither provably a player's nor provably an
// NPC's must stop the run, because "probably NPC" is how a player's assets get
// deleted by a tool that reported success.
//
// Nothing here opens a database. livingWorldReset.js takes its whole backend
// through `deps`, which is what keeps a destructive workflow inside the 14-second
// lane instead of behind a world boot nobody runs before pushing.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reset = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingWorldReset",
));

const SEP = reset.ROW_KEY_SEPARATOR;
const NOW = 1_700_000_000_000;

// A catalog over plain objects. `tables` maps a table name to its row keys;
// deletes are recorded so a test can assert what a run would have removed as
// well as what it did.
function createFakeCatalog(options = {}) {
  const tables = new Map(Object.entries(options.tables || {}));
  const deletes = [];
  const audits = [];
  return {
    deletes,
    audits,
    tableExists(table) {
      return tables.has(table);
    },
    listTableKeys(table) {
      return [...(tables.get(table) || [])];
    },
    deleteRows(table, keys) {
      deletes.push({ table, keys: [...keys] });
      const remaining = (tables.get(table) || []).filter((key) => !keys.includes(key));
      tables.set(table, remaining);
      return { success: true, removed: keys.length };
    },
    listPersistenceOwners() {
      return options.owners || [];
    },
    countBlueprintGenesisReceipts() {
      return options.blueprintReceipts === undefined ? 13 : options.blueprintReceipts;
    },
    countGrantedBlueprintOriginals() {
      return options.blueprintOriginals === undefined ? 1445 : options.blueprintOriginals;
    },
    readFallbackSupplyPolicy() {
      return options.supplyPolicy === undefined
        ? { fallbackFitsEnabled: true }
        : options.supplyPolicy;
    },
    recordResetAudit(record) {
      audits.push(record);
    },
  };
}

function createFakeCrews(options = {}) {
  const contracts = options.contracts || [];
  const manifests = options.manifests || [];
  const calls = { credits: [], returns: [], releases: [], retires: [] };
  return {
    calls,
    listContracts() {
      return contracts.map((row) => ({ ...row }));
    },
    listManifests({ contractID }) {
      return manifests.filter((row) => row.contractID === contractID).map((row) => ({ ...row }));
    },
    returnManifest(manifestID, ownerCharacterID) {
      calls.returns.push({ manifestID, ownerCharacterID });
      return options.cargoFails ? { success: false, errorMsg: "CARGO_STUCK" } : { success: true };
    },
    releaseShip(itemID, ownerCharacterID) {
      calls.releases.push({ itemID, ownerCharacterID });
      return { success: true };
    },
    creditOwner(characterID, amount, meta) {
      calls.credits.push({ characterID, amount, idempotencyKey: meta.idempotencyKey });
      return { success: true };
    },
    retireContract(contractID, record) {
      calls.retires.push({ contractID, record });
      return { success: true };
    },
  };
}

function createFakeBackups(options = {}) {
  return {
    statBackup(backupPath) {
      if (options.backupMissing) return { exists: false };
      return {
        exists: true,
        modifiedAtMs: options.backupAtMs === undefined ? NOW : options.backupAtMs,
        sizeBytes: options.backupBytes === undefined ? 230_694_912 : options.backupBytes,
        path: backupPath,
      };
    },
    statDatabase() {
      return { modifiedAtMs: options.databaseAtMs === undefined ? NOW - 60_000 : options.databaseAtMs };
    },
    rehearseRestore() {
      return options.restoreFails
        ? { ok: false, errorMsg: "backup opened but npcRuntimeState was unreadable" }
        : { ok: true, tables: { npcRuntimeState: 11_099 } };
    },
  };
}

// The world the happy path runs against: a stopped server, one settled-able
// crew, a fresh backup, and a population worth retiring.
function buildWorld(overrides = {}) {
  const catalog = createFakeCatalog({
    tables: {
      npcRuntimeState: [
        "livingUniverseMetaV2",
        `livingUniverseActorsV2${SEP}living_actor_0001`,
        `livingUniverseFlightsV2${SEP}living_flight_0001`,
        "livingEconomyMetaV2",
        `livingEconomyJobsV2${SEP}LEJ-1`,
      ],
      livingCorporationStock: ["meta", "stockByCorporationID"],
      npcEntities: ["entities", "nextEntityID"],
      characters: ["140000001", "140000002"],
      livingEconomyEventJournal: ["eventsByID"],
    },
    ...(overrides.catalog || {}),
  });
  const crews = createFakeCrews({
    contracts: [{
      contractID: "industrial-hireling-00000001",
      ownerCharacterID: 140000001,
      crewName: "Venture Crew #0001",
      state: "active",
      refundableLossEscrowISK: 2_500_000,
      contractBalanceISK: 500_000,
      statistics: { hullLosses: 0 },
      runtimeShipItemID: 0,
    }],
    manifests: [],
    ...(overrides.crews || {}),
  });
  const backups = createFakeBackups(overrides.backups || {});
  return {
    catalog,
    crews,
    backups,
    workflow: reset.createWorldReset({ catalog, crews, backups, now: () => NOW }),
  };
}

function goodOptions(extra = {}) {
  return {
    backupPath: "D:/backups/world-2026-09-08.sqlite",
    activation: reset.ACTIVATION_PHRASE,
    settled: true,
    ...extra,
  };
}

function codes(blockers) {
  return blockers.map((row) => row.code).sort();
}

test("classifies a player character, a synthetic pilot and neither", () => {
  assert.equal(reset.classifyCharacterID(140000001), "player");
  assert.equal(reset.classifyCharacterID(2120000417), "npc");
  assert.equal(reset.classifyCharacterID(2140000042), "npc");
  // Above every player identifier this server mints and below the synthetic
  // base. Nothing owns this range, which is exactly why it must not be guessed.
  assert.equal(reset.classifyCharacterID(2_050_000_000), "ambiguous");
  assert.equal(reset.classifyCharacterID(0), "ambiguous");
});

test("the inventory counts only the rows its scope would clear", () => {
  const { workflow } = buildWorld();
  const population = workflow.inventory({ scope: "population" });
  const withEconomy = workflow.inventory({ scope: "economy" });

  const npcRuntimeRows = population.tables
    .filter((row) => row.table === "npcRuntimeState")
    .reduce((sum, row) => sum + row.rows, 0);
  assert.equal(npcRuntimeRows, 3, "the two living-economy documents are out of population scope");
  assert.ok(withEconomy.rowsToClear > population.rowsToClear);
  assert.equal(population.ambiguous.length, 0);
});

test("the inventory names what it preserves, including the blueprint items", () => {
  const { workflow } = buildWorld();
  const preserved = workflow.inventory().preserved.map((row) => row.table);
  for (const table of ["characters", "items", "marketRuntime", "walletAuthorityState"]) {
    assert.ok(preserved.includes(table), `${table} must be named as preserved`);
  }
});

test("an unclassifiable character blocks the reset", () => {
  const { workflow, catalog } = buildWorld({
    catalog: { tables: {
      npcRuntimeState: ["livingUniverseMetaV2"],
      characters: ["140000001", "2050000000"],
    } },
  });
  const gate = workflow.preflight(goodOptions());
  assert.ok(codes(gate.blockers).includes("OWNERSHIP_AMBIGUOUS"));
  assert.equal(catalog.deletes.length, 0);

  const attempt = workflow.execute(goodOptions());
  assert.equal(attempt.success, false);
  assert.equal(catalog.deletes.length, 0, "a blocked reset deletes nothing");
});

test("a live persistence lease blocks the reset", () => {
  const { workflow } = buildWorld({
    catalog: { owners: [{ owner_role: "world", active: 1, lease_expires_at: NOW + 30_000 }] },
  });
  const gate = workflow.preflight(goodOptions());
  assert.ok(codes(gate.blockers).includes("SERVER_RUNNING"));
});

test("an expired lease left by a crash is not a running server", () => {
  const { workflow } = buildWorld({
    catalog: { owners: [{ owner_role: "world", active: 1, lease_expires_at: NOW - 1 }] },
  });
  const gate = workflow.preflight(goodOptions());
  assert.ok(!codes(gate.blockers).includes("SERVER_RUNNING"));
  assert.deepEqual(gate.checks.serverStopped.stale, ["world"]);
});

test("a backup older than the world it protects is refused", () => {
  const { workflow } = buildWorld({ backups: { backupAtMs: NOW - 3_600_000, databaseAtMs: NOW } });
  const gate = workflow.preflight(goodOptions());
  assert.ok(codes(gate.blockers).includes("BACKUP_STALE"));
});

test("a backup that will not restore is refused", () => {
  const { workflow } = buildWorld({ backups: { restoreFails: true } });
  const gate = workflow.preflight(goodOptions());
  assert.ok(codes(gate.blockers).includes("RESTORE_UNTESTED"));
});

// An operator who has decided to reset a world they do not mind losing should
// not have to manufacture a backup to satisfy the tool. The gate still runs and
// still says its piece; it just stops being a refusal.
test("an operator can run without a backup, and is warned rather than refused", () => {
  const { workflow, catalog } = buildWorld();
  const gate = workflow.preflight(goodOptions({ backupPath: "", skipBackup: true }));
  assert.equal(gate.ok, true);
  assert.ok(!codes(gate.blockers).includes("BACKUP_MISSING"));
  assert.ok(codes(gate.warnings).includes("BACKUP_MISSING"), "the risk is still stated");

  const result = workflow.execute(goodOptions({ backupPath: "", skipBackup: true }));
  assert.equal(result.success, true);
  assert.equal(result.backupSkipped, true, "the audit records that there was no safety net");
  assert.ok(catalog.deletes.length > 0);
});

// A named backup that turns out to be stale or unreadable is worth reporting
// even when the operator has waved the gate through, because the difference
// between "no backup" and "a backup that would not have worked" is one an
// operator can act on.
test("skipping the backup gate still reports a backup that would not have worked", () => {
  const { workflow } = buildWorld({ backups: { backupAtMs: NOW - 3_600_000, databaseAtMs: NOW } });
  const gate = workflow.preflight(goodOptions({ skipBackup: true }));
  assert.equal(gate.ok, true);
  assert.ok(codes(gate.warnings).includes("BACKUP_STALE"));
});

test("the activation phrase has to be typed out", () => {
  const { workflow } = buildWorld();
  assert.ok(codes(workflow.preflight(goodOptions({ activation: "" })).blockers)
    .includes("ACTIVATION_MISSING"));
  assert.ok(codes(workflow.preflight(goodOptions({ activation: "yes" })).blockers)
    .includes("ACTIVATION_MISSING"));
  assert.ok(!codes(workflow.preflight(goodOptions({ activation: "  Retire The NPC World " })).blockers)
    .includes("ACTIVATION_MISSING"), "case and surrounding space are not the test");
});

test("open crew contracts block a reset that has not settled them", () => {
  const { workflow } = buildWorld();
  const gate = workflow.preflight(goodOptions({ settled: false }));
  assert.ok(codes(gate.blockers).includes("SETTLEMENT_NOT_RUN"));
  assert.equal(gate.checks.settlement.totalISK, 3_000_000);
});

test("cargo still in flight blocks the settlement and the reset", () => {
  const { workflow } = buildWorld({
    crews: {
      contracts: [{
        contractID: "industrial-hireling-00000001",
        ownerCharacterID: 140000001,
        refundableLossEscrowISK: 2_500_000,
        contractBalanceISK: 0,
      }],
      manifests: [{
        manifestID: "industrial-haul-00000001",
        contractID: "industrial-hireling-00000001",
        status: "in_transit",
      }],
    },
  });
  const settlement = workflow.settle();
  assert.equal(settlement.success, false);
  assert.equal(settlement.errorMsg, "SETTLEMENT_INCOMPLETE");
  assert.ok(codes(workflow.preflight(goodOptions()).blockers).includes("SETTLEMENT_INCOMPLETE"));
});

test("a crew contract with no owner is ambiguous, not abandoned", () => {
  const { workflow } = buildWorld({
    crews: { contracts: [{ contractID: "industrial-hireling-00000009", ownerCharacterID: 0 }] },
  });
  const plan = workflow.planSettlement();
  assert.equal(plan.contracts.length, 0);
  assert.equal(plan.ambiguous.length, 1);
  assert.match(plan.ambiguous[0].reason, /names no owner/);
  assert.ok(codes(workflow.preflight(goodOptions()).blockers).includes("OWNERSHIP_AMBIGUOUS"));
});

test("settlement returns cargo, releases ships and pays what is owed, once", () => {
  const { workflow, crews } = buildWorld({
    crews: {
      contracts: [{
        contractID: "industrial-hireling-00000001",
        ownerCharacterID: 140000001,
        refundableLossEscrowISK: 2_500_000,
        contractBalanceISK: 500_000,
        runtimeShipItemID: 1_002_003_004,
        statistics: { hullLosses: 0 },
      }],
      manifests: [{
        manifestID: "industrial-haul-00000004",
        contractID: "industrial-hireling-00000001",
        status: "delivered",
      }],
    },
  });

  const result = workflow.settle();
  assert.equal(result.success, true);
  assert.equal(result.totalISK, 3_000_000);
  assert.deepEqual(crews.calls.releases, [{ itemID: 1_002_003_004, ownerCharacterID: 140000001 }]);
  assert.deepEqual(crews.calls.returns.map((row) => row.manifestID), ["industrial-haul-00000004"]);
  assert.equal(crews.calls.credits.length, 1);
  // Keyed on the contract, so a retried settlement is a no-op at the wallet
  // rather than a second payout.
  assert.equal(
    crews.calls.credits[0].idempotencyKey,
    "npc-world-reset:settle:industrial-hireling-00000001",
  );
  assert.equal(crews.calls.retires.length, 1);
});

test("losses already charged come out of what the escrow returns", () => {
  const { workflow } = buildWorld({
    crews: {
      contracts: [{
        contractID: "industrial-hireling-00000002",
        ownerCharacterID: 140000001,
        refundableLossEscrowISK: 2_500_000,
        escrowConsumedISK: 1_000_000,
        contractBalanceISK: 0,
        statistics: { hullLosses: 2 },
      }],
    },
  });
  assert.equal(workflow.planSettlement().totalISK, 1_500_000);
});

test("a dry-run settlement changes nothing", () => {
  const { workflow, crews } = buildWorld();
  const result = workflow.settle({ dryRun: true });
  assert.equal(result.success, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.settlements[0].applied, false);
  assert.equal(crews.calls.credits.length, 0);
  assert.equal(crews.calls.retires.length, 0);
});

test("a failed cargo return leaves the contract open rather than closing it", () => {
  const { workflow, crews } = buildWorld({
    crews: {
      cargoFails: true,
      contracts: [{
        contractID: "industrial-hireling-00000003",
        ownerCharacterID: 140000001,
        refundableLossEscrowISK: 1_000_000,
      }],
      manifests: [{
        manifestID: "industrial-haul-00000007",
        contractID: "industrial-hireling-00000003",
        status: "delivered",
      }],
    },
  });
  const result = workflow.settle();
  assert.equal(result.success, false);
  assert.deepEqual(result.failures.map((row) => row.step), ["cargo"]);
  assert.equal(crews.calls.credits.length, 0, "money does not move when the cargo did not");
  assert.equal(crews.calls.retires.length, 0);
});

test("blueprint genesis receipts without their originals block the reset", () => {
  const { workflow } = buildWorld({
    catalog: { blueprintReceipts: 13, blueprintOriginals: 0 },
  });
  assert.ok(codes(workflow.preflight(goodOptions()).blockers).includes("GENESIS_RECEIPTS_MISSING"));
});

test("a world with no supported fallback and no grounding is refused until the operator says so", () => {
  const { workflow } = buildWorld({ catalog: { supplyPolicy: {} } });
  assert.ok(codes(workflow.preflight(goodOptions()).blockers).includes("SUPPLY_UNPROVEN"));
  assert.ok(!codes(workflow.preflight(goodOptions({ allowUnsupplied: true })).blockers)
    .includes("SUPPLY_UNPROVEN"));
  const grounding = buildWorld({ catalog: { supplyPolicy: { groundUnsuppliedPilots: true } } });
  assert.ok(!codes(grounding.workflow.preflight(goodOptions()).blockers).includes("SUPPLY_UNPROVEN"));
});

// C16-D: the old livingUniverseCorporationStockGroundUnsuppliedPilots setting is retired. An old
// settings profile that still says false, with fallback fits off, used to make the REAL tool report
// "no grounding" and block the reset, though the runtime always grounds with corporation stock on.
test("the reset tool's real supply policy ignores an old GroundUnsupplied=false profile: no SUPPLY_UNPROVEN", () => {
  const fs = require("fs");
  const tool = require(path.join(__dirname, "../../tools/living-universe/reset-npc-world"));
  const stubDb = { prepare: () => ({ all: () => [] }) };
  const realRead = fs.readFileSync;
  fs.readFileSync = function patched(file, ...rest) {
    if (String(file).endsWith("evejs.config.x-eve.json")) {
      return JSON.stringify({
        livingUniverseCorporationStockGroundUnsuppliedPilots: false,
        livingUniverseFallbackFitTripCount: 0,
      });
    }
    return realRead.call(this, file, ...rest);
  };
  let policy;
  try {
    policy = tool.createSqliteCatalog(stubDb, { readonly: true }).readFallbackSupplyPolicy();
  } finally {
    fs.readFileSync = realRead;
  }
  assert.equal(policy.fallbackFitsEnabled, false, "fallback fits are off in this profile");
  const { workflow } = buildWorld({ catalog: { supplyPolicy: policy } });
  assert.ok(!codes(workflow.preflight(goodOptions()).blockers).includes("SUPPLY_UNPROVEN"));
});

test("every blocker is reported in one pass, not one run at a time", () => {
  const { workflow } = buildWorld({
    catalog: {
      owners: [{ owner_role: "world", active: 1, lease_expires_at: NOW + 30_000 }],
      supplyPolicy: {},
    },
    backups: { backupMissing: true },
  });
  const gate = workflow.preflight({ scope: "population" });
  assert.ok(gate.blockers.length >= 5, `expected the whole list, got ${codes(gate.blockers)}`);
  for (const code of ["SERVER_RUNNING", "BACKUP_MISSING", "ACTIVATION_MISSING", "SUPPLY_UNPROVEN"]) {
    assert.ok(codes(gate.blockers).includes(code), `${code} missing from ${codes(gate.blockers)}`);
  }
});

test("a clean run clears the NPC population and leaves the economy alone", () => {
  const { workflow, catalog } = buildWorld();
  const result = workflow.execute(goodOptions());
  assert.equal(result.success, true);

  const removedByTable = new Map();
  for (const entry of catalog.deletes) {
    removedByTable.set(entry.table, [...(removedByTable.get(entry.table) || []), ...entry.keys]);
  }
  assert.deepEqual(
    removedByTable.get("npcRuntimeState").sort(),
    [
      `livingUniverseActorsV2${SEP}living_actor_0001`,
      `livingUniverseFlightsV2${SEP}living_flight_0001`,
      "livingUniverseMetaV2",
    ].sort(),
  );
  assert.ok(removedByTable.has("livingCorporationStock"));
  assert.ok(!removedByTable.has("characters"), "characters are never deleted");
  assert.ok(!removedByTable.has("livingEconomyEventJournal"), "the journal is out of population scope");
  assert.equal(catalog.audits.length, 1);
  assert.equal(catalog.audits[0].scope, "population");
});

test("the economy scope additionally clears the living economy record", () => {
  const { workflow, catalog } = buildWorld();
  const result = workflow.execute(goodOptions({ scope: "economy" }));
  assert.equal(result.success, true);
  const tables = catalog.deletes.map((entry) => entry.table);
  assert.ok(tables.includes("livingEconomyEventJournal"));
  const npcRuntimeKeys = catalog.deletes
    .filter((entry) => entry.table === "npcRuntimeState")
    .flatMap((entry) => entry.keys);
  assert.ok(npcRuntimeKeys.includes("livingEconomyMetaV2"));
  assert.equal(result.scope, "economy");
});
