"use strict";
// Tests for LU-Monitor reader, run against the generated fixture.
//
//   node fixture.js          # once, to build fixture-gamestore.sqlite
//   node --test reader.test.js
//
// The fixture's contract records come from Living Universe's own contract
// service, so these assertions pin the reader to the real record shape rather
// than to a hand-written sample.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe, it, before } = require("node:test");
const { DatabaseSync } = require("node:sqlite");

const reader = require("./reader.js");
const { BUILT_AT_KEY } = require("./fixture.js");
const {
  CONTRACTS_TABLE,
  ROW_KEY_SEP,
  explodeToRows,
} = require("./gamestoreRows.js");
const { NameBook } = require("./names.js");

const HERE = __dirname;
const FIXTURE_DB = path.join(HERE, "fixture-gamestore.sqlite");

function fixtureBuiltAtMs() {
  const connection = reader.openReadonly(FIXTURE_DB);
  let row;
  try {
    row = connection
      .prepare(`SELECT json FROM "${CONTRACTS_TABLE}" WHERE key = ?`)
      .get(BUILT_AT_KEY);
  } finally {
    connection.close();
  }
  if (!row) {
    throw new Error(
      "fixture predates the build-time marker -- run: node fixture.js"
    );
  }
  return Number(JSON.parse(row.json).builtAtMs);
}

describe("read_panel against the fixture", {
  skip: fs.existsSync(FIXTURE_DB)
    ? false
    : "fixture-gamestore.sqlite is missing -- run: node fixture.js",
}, () => {
  let book;
  let nowMs;
  let panel;

  before(() => {
    book = NameBook.load();
    // Read the fixture as of the moment it was built. One of its contracts is
    // deliberately minutes from expiry, so a wall-clock read used to fail on
    // the file's age alone and the only cure was remembering to rebuild.
    nowMs = fixtureBuiltAtMs();
    panel = reader.readPanel(FIXTURE_DB, { book, nowMs });
  });

  const byVersion = (schemaVersion) =>
    panel.contracts.find((c) => c.schemaVersion === schemaVersion);
  const byCrewType = (crewTypeID) =>
    panel.contracts.find((c) => c.crewTypeID === crewTypeID);

  it("reads every fixture contract", () => {
    assert.equal(panel.available, true, panel.message);
    assert.deepEqual(panel.errors, []);
    assert.equal(panel.contracts.length, 5);
  });

  it("covers both schema versions", () => {
    const versions = new Set(panel.contracts.map((c) => c.schemaVersion));
    assert.deepEqual([...versions].sort(), [1, 2]);
  });

  it("legacy contract has no crew roster and no payroll", () => {
    const legacy = byVersion(1);
    assert.equal(legacy.crew.isCrew, false);
    assert.deepEqual(legacy.crew.members, []);
    assert.equal(legacy.money.payrollPerHour, 0);
    assert.equal(legacy.cargo.hasDetail, false);
  });

  it("crew contract roster matches the catalog", () => {
    const barge = byCrewType("barge_crew");
    // 3 Retrievers, 1 Porpoise, 1 Miasmos -- docs/LU-MONITOR.md tier table.
    assert.equal(barge.crew.total, 5);
    assert.equal(barge.money.payrollPerHour, 1_500_000);
    const hulls = barge.crew.members.map((m) => m.shipTypeName).sort();
    assert.deepEqual(hulls, [
      "Miasmos", "Porpoise", "Retriever", "Retriever", "Retriever",
    ]);
  });

  it("orders and states are labelled", () => {
    const barge = byCrewType("barge_crew");
    assert.equal(barge.order, "support_mining");
    assert.equal(barge.orderLabel, "Mining");
    const paused = byCrewType("venture_crew");
    assert.equal(paused.state, "paused");
    assert.equal(paused.stateLabel, "Paused");
    assert.equal(paused.isActive, true, "paused contracts still count as active");
  });

  it("hull loss counts on the contract, not the roster", () => {
    // recordHullLoss() bumps the contract counter and leaves members alone.
    // Member state: "lost" is set by the runtime, not by this call, so the two
    // figures move independently. The panel shows both.
    const venture = byCrewType("venture_crew");
    assert.equal(venture.crew.hullLosses, 1);
    assert.equal(venture.crew.lost, 0);
    assert.equal(venture.crew.alive, venture.crew.total);
    assert.equal(panel.totals.hullLosses, 1);
  });

  it("names resolve to real places", (t) => {
    if (!book.loaded) {
      t.skip("names.json is missing -- run: node build_names.js names.json");
      return;
    }
    const barge = byCrewType("barge_crew");
    assert.equal(barge.location.currentSystem.name, "Jita");
    assert.equal(barge.location.currentSystem.region, "The Forge");
    assert.equal(
      barge.location.homeStation.name,
      "Jita IV - Moon 4 - Caldari Navy Assembly Plant"
    );
  });

  it("expiring contract reports a short remaining time", () => {
    const rorqual = byCrewType("rorqual_industrial_division");
    const remainingMs = rorqual.time.expiresInMs;
    assert.notEqual(remainingMs, null);
    assert.ok(remainingMs > 0);
    assert.ok(remainingMs < 20 * 60 * 1000);
  });

  it("totals sum the active contracts", () => {
    const totals = panel.totals;
    const active = panel.contracts.filter((c) => c.isActive);
    assert.equal(totals.activeCount, active.length);
    const expected = active.reduce((sum, c) => sum + c.money.payrollPerHour, 0);
    assert.ok(Math.abs(totals.payrollPerHour - expected) < 1e-6);
    // venture 250k + barge 1.5M + exhumer security 8M + rorqual 72M.
    assert.equal(totals.payrollPerHour, 81_750_000);
  });

  it("money is reported as uncharged", () => {
    for (const contract of panel.contracts) {
      assert.equal(
        contract.money.charged, false,
        "the hireling economy is not implemented; nothing is billed"
      );
    }
  });

  it("notional accrual tracks the quoted rate", () => {
    const fresh = reader.readPanel(FIXTURE_DB, { book, nowMs });
    const rorqual = fresh.contracts.find(
      (c) => c.crewTypeID === "rorqual_industrial_division"
    );
    const expected = rorqual.money.payrollPerHour *
      (rorqual.money.elapsedMs / reader.HOUR_MS);
    assert.ok(Math.abs(rorqual.money.notionalAccrued - expected) < 1e-3);
    // It was hired ~23h49m ago, so the notional figure is nearly a full day.
    assert.ok(rorqual.money.notionalAccrued > 23 * 72_000_000);
  });
});

describe("mining support boost state", () => {
  // The three cases the panel has to tell apart. Getting these confused is
  // what let a Porpoise sit on grid with an online burst, boosting nobody,
  // and look exactly like one that was working.
  const book = NameBook.load();
  const nowMs = 1_700_000_000_000;

  const normalize = (miningSupport) =>
    reader.normalizeContract(
      "c1",
      {
        serial: 1,
        schemaVersion: 2,
        state: "active",
        order: "support_mining",
        miningSupport,
      },
      nowMs,
      book
    ).miningSupport;

  it("reports no support state before the crew has been on grid", () => {
    assert.equal(normalize(undefined), null);
  });

  it("distinguishes a crew with no burst fitted from a broken one", () => {
    const none = normalize({ burstsConfigured: 0, burstsActive: 0 });
    assert.equal(none.configured, 0);
    assert.equal(none.boosting, false);
    assert.equal(none.label, "No boost fitted");
  });

  it("reports a running burst as boosting", () => {
    const live = normalize({ burstsConfigured: 1, burstsActive: 1 });
    assert.equal(live.boosting, true);
    assert.equal(live.label, "Boosting (1/1)");
    assert.equal(live.lastErrorLabel, null);
  });

  it("reports a fitted-but-idle burst with its reason", () => {
    const idle = normalize({
      burstsConfigured: 1,
      burstsActive: 0,
      lastErrorMsg: "COMMAND_BURST_WEAPON_TIMER_FAILED",
    });
    assert.equal(idle.boosting, false);
    assert.equal(idle.label, "Not boosting (0/1)");
    assert.equal(idle.lastErrorLabel, "blocked by crimewatch preflight");
  });

  it("passes an unmapped error code through rather than hiding it", () => {
    const idle = normalize({
      burstsConfigured: 2,
      burstsActive: 1,
      lastErrorMsg: "SOMETHING_NEW",
    });
    assert.equal(idle.lastErrorLabel, "SOMETHING_NEW");
  });

  it("counts boosting and broken crews across the fleet", () => {
    const contracts = [
      { miningSupport: { burstsConfigured: 1, burstsActive: 1 } },
      { miningSupport: { burstsConfigured: 1, burstsActive: 0 } },
      { miningSupport: { burstsConfigured: 0, burstsActive: 0 } },
      { miningSupport: undefined },
    ].map((extra, index) =>
      reader.normalizeContract(
        `c${index}`,
        { serial: index, schemaVersion: 2, state: "active", ...extra },
        nowMs,
        book
      )
    );
    const totals = reader.summarize(contracts);
    assert.equal(totals.boostingCount, 1);
    assert.equal(totals.boostBrokenCount, 1);
  });
});

describe("degraded input", () => {
  // The panel has to stay up when the data does not.

  function writeDb(dbPath, createTable) {
    fs.rmSync(dbPath, { force: true });
    const connection = new DatabaseSync(dbPath);
    try {
      if (createTable) {
        connection.exec(
          `CREATE TABLE "${CONTRACTS_TABLE}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`
        );
      } else {
        connection.exec("CREATE TABLE somethingElse (key TEXT)");
      }
    } finally {
      connection.close();
    }
  }

  it("missing database is reported, not raised", () => {
    const panel = reader.readPanel(path.join(HERE, "does-not-exist.sqlite"));
    assert.equal(panel.available, false);
    assert.match(panel.message, /No game store/);
  });

  it("missing table is reported as Living Universe off", () => {
    const dbPath = path.join(HERE, "test-empty.sqlite");
    writeDb(dbPath, false);
    try {
      const panel = reader.readPanel(dbPath);
      assert.equal(panel.available, false);
      assert.match(panel.message, /industrialHirelingsEnabled/);
    } finally {
      fs.rmSync(dbPath, { force: true });
    }
  });

  it("empty table prompts the hire command", () => {
    const dbPath = path.join(HERE, "test-empty-table.sqlite");
    writeDb(dbPath, true);
    try {
      const panel = reader.readPanel(dbPath);
      assert.equal(panel.available, true);
      assert.deepEqual(panel.contracts, []);
      assert.match(panel.message, /\/hireling hire crew/);
    } finally {
      fs.rmSync(dbPath, { force: true });
    }
  });

  it("one unparseable row does not lose the others", () => {
    const dbPath = path.join(HERE, "test-corrupt.sqlite");
    const rows = explodeToRows(
      { contracts: { good: { contractID: "good", serial: 1, state: "active" } } },
      ["contracts"]
    );
    const connection = new DatabaseSync(dbPath);
    try {
      connection.exec(
        `CREATE TABLE "${CONTRACTS_TABLE}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`
      );
      const insert = connection.prepare(
        `INSERT INTO "${CONTRACTS_TABLE}" (key, json) VALUES (?, ?)`
      );
      for (const [key, value] of Object.entries(rows)) {
        insert.run(key, JSON.stringify(value));
      }
      insert.run("contracts" + ROW_KEY_SEP + "broken", "{not json");
    } finally {
      connection.close();
    }

    try {
      const panel = reader.readPanel(dbPath);
      assert.equal(panel.available, true);
      assert.equal(panel.contracts.length, 1);
      assert.equal(panel.errors.length, 1);
      assert.equal(panel.errors[0].contractID, "broken");
    } finally {
      fs.rmSync(dbPath, { force: true });
    }
  });

  it("reader cannot write", () => {
    // Read-only is enforced by SQLite, not by this module's good manners.
    const dbPath = path.join(HERE, "test-readonly.sqlite");
    writeDb(dbPath, true);
    try {
      const connection = reader.openReadonly(dbPath);
      assert.throws(() => {
        connection
          .prepare(`INSERT INTO "${CONTRACTS_TABLE}" (key, json) VALUES (?, ?)`)
          .run("contracts", "{}");
      });
      connection.close();
    } finally {
      fs.rmSync(dbPath, { force: true });
    }
  });
});
