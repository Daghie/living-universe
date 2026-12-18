"use strict";

// THE HALF A REGISTRY CANNOT DO FOR ITSELF.
//
// A registry that discovers files makes adding a stage cheap. It cannot tell you
// that the file you added is wrong, or that you added it and forgot to give it an
// order, or that two stages disagree about who runs first -- because a stage that
// fails to register is simply a stage that is not there, and a pulse missing one
// of its 23 steps runs perfectly happily and produces the wrong economy.
//
// So this file walks the directory itself and asserts against what actually
// registered. Shaped after the guard test on ../src/space/npc/governance/
// npcCatalogRegistry.js, which exists for the same reason and whose header is the
// argument for both: "There were two hardcoded lists of them and they were not the
// same list."
//
// It reaches livingEconomyRuntime for the real port, and that pulls in gameStore,
// so it takes a scratch store first. Nothing here starts a world or a tick.
require(require("path").join(__dirname, "helpers/isolatedGameStore"));
const worldData = require("./helpers/referenceData").linkWorldData();

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");
const {
  createPulseRegistry,
  listStageFiles,
  stagesDirectory,
} = require(path.join(AMBIENT, "./livingEconomyPulseRegistry"));
const miningStockDemandStage = require(path.join(
  AMBIENT,
  "./livingEconomyPulseStages/23-miningStockDemand",
));
const planningShardStage = require(path.join(
  AMBIENT,
  "./livingEconomyPulseStages/05-planningShard",
));
const miningDemand = require(path.join(AMBIENT, "./livingEconomyMiningDemand"));
const stateStore = require(path.join(AMBIENT, "./livingEconomyState"));
const catalog = require(path.join(AMBIENT, "./livingEconomyCatalog"));

// Forced rather than waited for: registration is lazy, so without this the first
// thing to check the stages would be the first pulse on a live server.
// An instance of its own rather than the process singleton. Nothing here installs state, but the
// registry and the port are read off whichever runtime is asked, and asking the singleton is what
// makes a file order-coupled -- so it asks one of its own.
const economy = require(path.join(AMBIENT, "./livingEconomyRuntime"))
  .createLivingEconomyRuntime();
const registry = economy._testing.getPulseRegistry();
const stages = registry.list();

test("first post-load mining settlement obtains factory input needs before choosing a sale", async () => {
  const stage = require(path.join(AMBIENT, "livingEconomyPulseStages/09-miningSettlement"));
  let plan = null, plans = 0, retained = 0, settlements = 0;
  const ledger = { factionResources: {}, factionAccess: { active: () => true, stations: () => [], productionStations: () => [] } };
  const port = { runtimeState: { miningDeposits: {} }, catalog: { STATIONS: [] },
    getCorporationStockLedger: () => ledger, getStockRow: () => ({ quantity: 0 }),
    getStockInputPlan: () => plan, listReplacementRequirements: () => [], demandCoverage: { audit: async () => {} },
    workforce: { createWorkerIndex: () => ({}) },
    industry: { listActiveJobs: () => [], getMaxParallelHullLines: () => 1 },
    planStockInputs: async () => { plans++; plan = { rows: [{ typeID: 34, remainingQuantity: 400 }] }; },
    processPendingMiningDeposits: () => { settlements++; retained += plan?.rows[0].remainingQuantity || 0; },
    // #271: the borrowed demandCoverage stage takes its faction view from the port.
    createFactionSupply: () => require(path.join(AMBIENT, "livingFactionEconomy")).createFactionEconomy({
      ledger, catalog: port.catalog, getStockRow: port.getStockRow }),
  };
  const context = { port, pass: { get: () => new Map() }, livingState: { flights: {} }, nowMs: 100 };
  await stage.run(context);
  assert.equal(retained, 400, "a cold derived cache cannot be treated as absence of factory demand");
  await stage.run(context);
  assert.equal(plans, 1, "warm settlement does not repeat whole-world demand planning");
  plan = null;
  port.planStockInputs = async () => { throw Error("planning unavailable"); };
  const reported = [];
  port.reportFailure = (...row) => reported.push(row);
  await stage.run(context);
  assert.equal(settlements, 3, "a planning failure never stops ore settlement");
  assert.deepEqual(reported.map(row => [row[0], row[1], row[2].message]), [["miningSettlement", "stockInputPlan", "planning unavailable"]]);
  await stage.run(context);
  assert.equal(settlements, 4, "and the next pulse settles again rather than waiting on planning");
});

test("every .js file in the stage directory registered", () => {
  const files = listStageFiles();
  assert.ok(files.length > 0, "no stage files found at all");
  // The failure this catches: a stage file that throws at require time, or one
  // whose descriptor the registry rejected, leaves a pulse quietly missing a step.
  assert.strictEqual(
    stages.length,
    files.length,
    `${files.length} stage files but ${stages.length} registered stages`,
  );
});

test("the numeric filename prefix agrees with the stage's order", () => {
  // `order` is the authority and the prefix is a reading aid, so they are allowed
  // to be different numbers -- but they must sort the same way, or the directory
  // listing lies about the pulse and every reader after this one is misled.
  const byPrefix = listStageFiles().map((name) => {
    const match = name.match(/^(\d+)-(.+)\.js$/);
    assert.ok(match, `"${name}" is not <number>-<stageId>.js`);
    return { prefix: Number(match[1]), id: match[2] };
  });
  const byOrder = stages.map((stage) => stage.id);
  assert.deepStrictEqual(
    byPrefix.map((entry) => entry.id),
    byOrder,
    "filename order and declared order disagree; renaming a file must not move a stage",
  );
});

test("each stage's filename names the stage it declares", () => {
  for (const name of listStageFiles()) {
    const id = name.match(/^\d+-(.+)\.js$/)[1];
    const descriptor = require(path.join(stagesDirectory(), name));
    assert.strictEqual(
      descriptor.id,
      id,
      `${name} declares id "${descriptor.id}"; a file and its stage must not drift apart`,
    );
  }
});

test("no two stages share an order", () => {
  const seen = new Map();
  for (const stage of stages) {
    assert.ok(
      !seen.has(stage.order),
      `"${stage.id}" and "${seen.get(stage.order)}" share order ${stage.order}, `
        + "which leaves the pulse sequence undefined",
    );
    seen.set(stage.order, stage.id);
  }
});

// #74: the batched stock adjustment is a promise of the port, and the three places that used to default it per row
// (livingEconomySalvage, two in livingEconomyIndustry) now share ONE decision, adjustStocksOf. The salvage stage declares
// adjustStocks, the real port provides a function, the helper prefers the batch member, runs a hand-built single-row bag
// one row at a time with one argument each, and throws for a bag with neither (settleBatch would turn a missing function
// into one failed line per item).
test("adjustStocks is promised by the port; salvage and industry take it through one shared helper", async () => {
  const port = economy._testing.buildPulsePort();
  assert.equal(typeof port.adjustStocks, "function", "the real port provides adjustStocks");
  const salvageStage = stages.find((stage) => stage.id === "salvageRecovery");
  assert.ok(salvageStage.requires.includes("adjustStocks"), "the salvage stage declares adjustStocks");
  const { adjustStocksOf } = require("../src/_secondary/economyFailureIsolation");
  const batch = async (rows) => rows.map(() => ({ success: true }));
  assert.equal(adjustStocksOf({ adjustStocks: batch, adjustStock: async () => ({ success: false }) }, "x"), batch,
    "the batch member wins when the bag has both");
  const calls = [];
  const single = async (...args) => { calls.push(args); await new Promise((resolve) => setImmediate(resolve)); return { success: true, row: args[0] }; };
  const fallback = adjustStocksOf({ adjustStock: single }, "x");
  const results = await fallback([{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.deepEqual(results.map((result) => result.row.id), [1, 2, 3], "results keep the row order");
  assert.ok(calls.every((args) => args.length === 1), "one argument each: no (row, index, array)");
  for (const bag of [null, {}, { adjustStocks: "no" }, { adjustStock: "no" }]) {
    assert.throws(() => adjustStocksOf(bag, "livingEconomyIndustry"), /livingEconomyIndustry needs adjustStocks/);
  }
  for (const file of ["livingEconomySalvage.js", "livingEconomyIndustry.js"]) {
    const source = fs.readFileSync(path.join(AMBIENT, file), "utf8");
    assert.ok(source.includes("adjustStocksOf("), `${file} takes adjustStocks through the shared helper`);
    assert.ok(!/\.adjustStocks\s*\|\|/.test(source), `${file} still defaults adjustStocks with ||`);
    assert.ok(!/typeof\s+\w+\.adjustStocks\s*===/.test(source), `${file} still tests typeof adjustStocks itself`);
  }
});

test("every declared port member exists on the real port", () => {
  // The check the registry already makes, asserted here against the REAL port
  // rather than a fixture -- so a port member renamed in livingEconomyRuntime
  // fails the fast lane instead of failing inside a 100 ms tick.
  const portKeys = new Set(Object.keys(economy._testing.buildPulsePort()));
  for (const stage of stages) {
    for (const key of stage.requires) {
      assert.ok(
        portKeys.has(key),
        `"${stage.id}" requires port member "${key}", which the port does not provide`,
      );
    }
  }
});

test("every consumed value has a producer that runs earlier", () => {
  assert.strictEqual(registry.validate(), true);

  // And the ordering it enforces, stated once explicitly, because these two are
  // the whole reason the pulse was one function: stockMap is read by most of the
  // pulse and planningShard by four stages.
  const producerOrder = new Map();
  for (const stage of stages) {
    for (const name of stage.produces) producerOrder.set(name, stage.order);
  }
  assert.ok(producerOrder.has("stockMap"), "nothing produces stockMap");
  assert.ok(producerOrder.has("planningShard"), "nothing produces planningShard");
  for (const stage of stages) {
    for (const name of stage.consumes) {
      assert.ok(
        producerOrder.get(name) < stage.order,
        `"${stage.id}" consumes "${name}" from a stage that does not run earlier`,
      );
    }
  }
});

test("the pulse still ends by persisting state", () => {
  // statePersist also carries the pulse's success bookkeeping, which must land
  // after every stage that can throw. A stage added after it would be persisted a
  // pulse late.
  assert.strictEqual(stages[stages.length - 1].id, "statePersist");
});

test("the stage directory holds descriptors only", () => {
  // The message a reader gets when they put a helper in here. It is the same
  // discipline livingModules/ keeps, and for the same reason: the loop registers
  // every .js it finds, so a helper file is a registration failure.
  for (const name of fs.readdirSync(stagesDirectory())) {
    if (name.endsWith(".js") || name === "README.md") continue;
    assert.fail(`unexpected file in the stage directory: ${name}`);
  }
});

// The registry's own refusals. These are what make the declarations load-bearing
// rather than decorative, so each one is asserted against its own message.

function bareRegistry() {
  return createPulseRegistry({ portKeys: ["thing"] });
}

test("a stage requiring a port member that does not exist is refused", () => {
  assert.throws(
    () => bareRegistry().register({ id: "a", order: 1, requires: ["ghost"], run() {} }),
    /"a" requires port member "ghost", which the economy port does not provide/,
  );
});

test("a stage without an order is refused", () => {
  assert.throws(
    () => bareRegistry().register({ id: "a", run() {} }),
    /"a" needs a finite order/,
  );
});

test("two stages at one order are refused", () => {
  const subject = bareRegistry();
  subject.register({ id: "a", order: 5, run() {} });
  assert.throws(
    () => subject.register({ id: "b", order: 5, run() {} }),
    /"b" and "a" share order 5/,
  );
});

test("a stage consuming a value nothing produces is refused", () => {
  const subject = bareRegistry();
  subject.register({ id: "a", order: 1, consumes: ["ghost"], run() {} });
  assert.throws(() => subject.validate(), /"a" consumes "ghost", which no stage produces/);
});

test("a stage consuming a value produced later is refused", () => {
  const subject = bareRegistry();
  subject.register({ id: "early", order: 1, consumes: ["thing"], run() {} });
  subject.register({ id: "late", order: 9, produces: ["thing"], run() {} });
  assert.throws(
    () => subject.validate(),
    /"early" \(order 1\) consumes "thing" but its producer "late" \(order 9\)/,
  );
});

test("an undeclared read reports a stage failure rather than silently returning undefined", async () => {
  const subject = bareRegistry();
  subject.register({
    id: "sneaky", order: 1,
    run({ pass }) { pass.get("thing"); },
  });
  const failures = [];
  await subject.run({ runStage: (name, run) => run(), reportFailure: (...row) => failures.push(row) });
  assert.match(failures[0][2].message, /"sneaky" read "thing", which it does not declare/);
});

test("stages run in declared order, not registration order", async () => {
  const ran = [];
  const subject = bareRegistry();
  subject.register({ id: "third", order: 30, run() { ran.push("third"); } });
  subject.register({ id: "first", order: 10, run() { ran.push("first"); } });
  subject.register({ id: "second", order: 20, run() { ran.push("second"); } });
  await subject.run({ runStage: (name, run) => run() });
  assert.deepStrictEqual(ran, ["first", "second", "third"]);
});

test("a value set by one stage reaches a later one", async () => {
  const seen = [];
  const subject = bareRegistry();
  subject.register({
    id: "producer", order: 1, produces: ["thing"],
    run({ pass }) { pass.set("thing", 7); },
  });
  subject.register({
    id: "consumer", order: 2, consumes: ["thing"],
    run({ pass }) { seen.push(pass.get("thing")); },
  });
  subject.validate();
  await subject.run({ runStage: (name, run) => run() });
  assert.deepStrictEqual(seen, [7]);
});

// Stage isolation supersedes the old abort contract; see the independent error
// rules in docs/LIVING-ECONOMY-PERSISTENCE.md.
test("a failed producer discards partial output, defers its consumer and still runs independent stages and persistence", async () => {
  const ran = [], failures = [];
  const subject = bareRegistry();
  subject.register({ id: "boom", order: 1, produces: ["stock"], run({ pass }) {
    pass.set("stock", 99); throw new Error("stage failed");
  } });
  subject.register({ id: "dependent", order: 2, consumes: ["stock"], run() { ran.push("dependent"); } });
  subject.register({ id: "independent", order: 3, run() { ran.push("independent"); } });
  subject.register({ id: "persist", order: 4, consumes: ["stock"], optionalConsumes: ["stock"], run({ pass }) {
    assert.equal(pass.has("stock"), false); ran.push("persist");
  } });
  subject.validate();
  await subject.run({ runStage: (_name, run) => run(), reportFailure: (...row) => failures.push(row) });
  assert.deepEqual(ran, ["independent", "persist"]);
  assert.deepEqual(failures.map(row => row[0]), ["boom", "dependent"]);
  assert.match(failures[1][2].message, /STAGE_INPUT_UNAVAILABLE: stock/);
});

test("the mining stage preserves watches across rotating planning shards", () => {
  const state = stateStore.buildDefaultState();
  const halaima = {
    ...catalog.STATIONS.find(station => station.stationID === 60000880),
    regionID: 10000033,
  };
  const otherStation = {
    ...halaima,
    stationID: 60000004,
    regionID: 10000016,
  };
  const halaimaScope = `region:${halaima.regionID}`;
  const otherScope = `region:${otherStation.regionID}`;
  const key = "1000009:16265";
  const threshold = 10 * 60_000;
  const nowMs = 1_787_600_000_000;
  let shortagePresent = true;

  const ledger = {
    factionAccess: { stations: () => [] },
    factionResources: { available: () => 0 },
  };
  const port = {
    miningDemand,
    runtimeState: state,
    catalog,
    getCorporationStockLedger: () => ledger,
    getStockRow: () => ({ quantity: 0 }),
    createFactionSupply: () => require(path.join(AMBIENT, "livingFactionEconomy")).createFactionEconomy({
      ledger, catalog, getStockRow: port.getStockRow }),
    listUncreditedCustodyStock: () => [],
    listReplacementRequirements: () => [],
    getStockInputPlan: () => null,
    getMiningDemandBlockedForMs: () => threshold,
    addEvent() {},
    procurement: {
      listOreShortages(_stockMap, _getStockRow, options) {
        const includesHalaima = options.stations.some(
          station => Number(station.stationID) === Number(halaima.stationID),
        );
        if (!shortagePresent || !includesHalaima) return [];
        return [{
          stationID: halaima.stationID,
          systemID: halaima.systemID,
          corporationID: halaima.corporationID,
          factionID: halaima.factionID,
          resourceFamily: "ice",
          oreTypeID: 16265,
          oreTypeName: "White Glaze",
          shortage: 2_000,
          target: 2_000,
          current: 0,
          shortageRatio: 1,
        }];
      },
    },
  };
  const runShard = (planningShard, atMs) => miningStockDemandStage.run({
    port,
    pass: {
      get(name) {
        if (name === "stockMap") return new Map();
        if (name === "planningShard") return planningShard;
        throw new Error(`unexpected pass value ${name}`);
      },
    },
    nowMs: atMs,
  });
  const halaimaShard = { regionID: halaima.regionID, stations: [halaima] };
  const otherShard = { regionID: otherStation.regionID, stations: [otherStation] };

  assert.equal(runShard(halaimaShard, nowMs).raised, 0);
  assert.ok(state.miningDemandWatch[key], JSON.stringify(state.miningDemandWatch));
  assert.equal(runShard(otherShard, nowMs + 15_000).raised, 0);
  assert.ok(state.miningDemandWatch[key], JSON.stringify(state.miningDemandWatch));
  assert.equal(
    state.miningDemandWatch[key].observations[halaimaScope].shortSinceMs,
    nowMs,
  );
  assert.equal(state.miningDemandWatch[key].observations[otherScope], undefined);

  assert.equal(runShard(halaimaShard, nowMs + threshold + 1).raised, 1);
  assert.equal(miningDemand.listOpenDemands(state).length, 1);
  assert.equal(runShard(halaimaShard, nowMs + threshold + 15_000).raised, 0);
  assert.equal(miningDemand.listOpenDemands(state).length, 1);

  // A complete scan of Halaima with the shelf refilled clears only the watch;
  // it must not close or rewrite the already-open demand.
  shortagePresent = false;
  assert.equal(runShard(halaimaShard, nowMs + threshold + 30_000).raised, 0);
  assert.deepStrictEqual(state.miningDemandWatch, {});
  assert.equal(miningDemand.listOpenDemands(state).length, 1);
});

test("a 37-region pulse gives a mature ice shortage room among larger ore shortages", {
  skip: worldData.available ? false : worldData.reason,
}, () => {
  const runtime = require(path.join(AMBIENT, "./livingEconomyRuntime"))
    .createLivingEconomyRuntime();
  const shards = runtime._testing.REGIONAL_STOCK_SHARDS;
  assert.equal(shards.length, 37);
  let nextShard = runtime._testing.buildPulsePort().takeNextPlanningShard;
  const halaima = catalog.STATIONS.find(station => station.stationID === 60000880);
  const procurement = require(path.join(AMBIENT, "./livingEconomyProcurement"));
  const key = "1000009:16265";
  const halaimaScope = "region:10000033";
  const otherScope = "region:10000016";
  const threshold = 10 * 60_000;
  const start = 1_787_600_000_000;
  let state = stateStore.buildDefaultState();
  let halaimaQuantity = 0;
  let otherQuantity = 2_000;
  let regionalScans = 0;
  let globalBaseScans = 0;
  const oreShortages = Array.from({ length: 12 }, (_, index) => ({
    stationID: 60002833 + index,
    systemID: 30002700 + index,
    corporationID: 1000025 + index,
    factionID: 500001,
    resourceFamily: "ore",
    oreTypeID: 1230,
    oreTypeName: "Veldspar",
    shortage: 1_500_000,
  }));
  const iceShortage = (stationID) => ({
    stationID,
    systemID: halaima.systemID,
    corporationID: 1000009,
    factionID: 500001,
    resourceFamily: "ice",
    oreTypeID: 16265,
    oreTypeName: "White Glaze",
    shortage: 2_000,
  });
  const miningBase = {
    stationID: 60001666,
    systemID: 30001377,
    corporationID: 98190101,
    factionID: 500001,
  };
  const ledger = {
    factionAccess: {
      stations: () => { globalBaseScans += 1; return [miningBase]; },
      authorize: () => true,
      active: () => true,
    },
    factionResources: { available: () => 0 },
  };
  const port = {
    miningDemand,
    get runtimeState() { return state; },
    catalog,
    getCorporationStockLedger: () => ledger,
    getStockRow: (_stockMap, stationID, typeID) => ({
      quantity: Number(stationID) === 60000880 && Number(typeID) === 16265
        ? halaimaQuantity
        : Number(stationID) === 60000004 && Number(typeID) === 16265
          ? otherQuantity
          : 0,
    }),
    listUncreditedCustodyStock: () => [],
    listReplacementRequirements: () => [],
    getStockInputPlan: () => null,
    getMiningDemandBlockedForMs: () => threshold,
    addEvent() {},
    createFactionSupply: () => require(path.join(AMBIENT, "livingFactionEconomy")).createFactionEconomy({
      ledger, catalog, getStockRow: port.getStockRow }),
    procurement: {
      listOreShortages(_stockMap, getStockRow, options) {
        regionalScans += 1;
        const regionID = Number(options.stations[0]?.regionID);
        assert.ok(options.stations.every(station => Number(station.regionID) === regionID),
          "one pulse scanned stations outside its planning shard");
        if (regionID === 10000033) {
          const halaimaIce = procurement.listOreShortages(new Map(), getStockRow, {
            stations: options.stations.filter(station => station.stationID === 60000880),
            priorityRequirements: [],
            heldStock: [],
          }).filter(shortage => shortage.oreTypeID === 16265);
          return [
            ...oreShortages,
            ...halaimaIce,
          ];
        }
        return regionID === 10000016 &&
          getStockRow(null, 60000004, 16265).quantity < 2_000
          ? [iceShortage(60000004)] : [];
      },
    },
  };
  const scan = (nowMs) => {
    const previousIceRaisedAt = state.miningDemands[key]?.raisedAtMs || 0;
    let planningShard;
    planningShardStage.run({
      port: { takeNextPlanningShard: nextShard },
      pass: { set(name, value) {
        assert.equal(name, "planningShard");
        planningShard = value;
      } },
    });
    const result = miningStockDemandStage.run({
      port,
      pass: { get(name) {
        if (name === "stockMap") return new Map();
        if (name === "planningShard") return planningShard;
        throw new Error(`unexpected pass value ${name}`);
      } },
      nowMs,
    });
    return { regionID: planningShard.regionID, ...result,
      iceRaised: (state.miningDemands[key]?.raisedAtMs || 0) > previousIceRaisedAt };
  };
  const visits = [];
  for (let i = 0; i < shards.length * 3; i += 1) {
    const atMs = start + i * 15_000;
    const result = scan(atMs);
    if (result.regionID === 10000033) visits.push({ atMs, ...result });
  }
  assert.equal(visits.length, 3);
  assert.equal(visits[0].raised, 0);
  // #254/#264 owner, 3 Oct 2026: "Every mineral must be minable" adds Mercoxit requests.
  // The age assertion is about this region's ice, independently of that queue.
  assert.equal(visits[1].iceRaised, false, "the second ice visit is before ten minutes");
  assert.ok(visits[2].atMs - visits[0].atMs >= threshold);
  assert.equal(state.miningDemands[key]?.resourceFamily, "ice");
  assert.equal(state.miningDemands[key]?.stationID, 60000880);
  assert.equal(state.miningDemands[key]?.factionID, 500001);
  assert.equal(state.miningDemands[key]?.requestedUnits, 2_000);
  assert.equal(
    Object.values(state.miningDemands).filter(d => d.status === "open" && d.demandID === key).length,
    1,
  );
  assert.ok(Object.values(state.miningDemands).some(d => d.corporationID === 98190101),
    "global reserve demands were absent from the replay");

  // A restart keeps the regional clock, and another region can observe the
  // same corporation/item without owning Halaima's observation.
  state = stateStore._testing.normalizeState(JSON.parse(JSON.stringify(state)));
  nextShard = require(path.join(AMBIENT, "./livingEconomyRuntime"))
    .createLivingEconomyRuntime()._testing.buildPulsePort().takeNextPlanningShard;
  otherQuantity = 0;
  for (let i = 0; i < shards.length * 2; i += 1) {
    scan(start + (shards.length * 3 + i) * 15_000);
  }
  assert.ok(state.miningDemandWatch[key].observations[halaimaScope]);
  assert.ok(state.miningDemandWatch[key].observations[otherScope]);
  assert.equal(state.miningDemands[key].raisedAtMs, visits[2].atMs);

  // Refilled stock clears only the scope actually scanned. The open request
  // remains until its mission closes; a later shortage can reopen after expiry.
  halaimaQuantity = 2_000;
  for (let i = 0; i < shards.length; i += 1) scan(start + (shards.length * 5 + i) * 15_000);
  assert.equal(state.miningDemandWatch[key].observations[halaimaScope], undefined);
  assert.ok(state.miningDemandWatch[key].observations[otherScope]);
  otherQuantity = 2_000;
  for (let i = 0; i < shards.length; i += 1) scan(start + (shards.length * 6 + i) * 15_000);
  assert.equal(state.miningDemandWatch[key], undefined);
  assert.equal(state.miningDemands[key].status, "open");

  halaimaQuantity = 0;
  for (let i = 0; i < shards.length * 3; i += 1) {
    scan(start + (shards.length * 7 + i) * 15_000);
  }
  assert.equal(state.miningDemands[key].raisedAtMs, visits[2].atMs,
    "an open request was duplicated during repeated shortage cycles");
  const reopenAtMs = start + 145 * 60_000;
  assert.ok(miningDemand.expireStaleDemands(state, reopenAtMs) > 0);
  for (let i = 0; i < shards.length; i += 1) scan(reopenAtMs + i * 15_000);
  assert.equal(state.miningDemands[key].status, "open");
  assert.ok(state.miningDemands[key].raisedAtMs > visits[2].atMs,
    `an expired request was not reopened: ${JSON.stringify({
      visit: visits[2], demand: state.miningDemands[key], watch: state.miningDemandWatch[key],
    })}`);
  assert.equal(
    Object.values(state.miningDemands).filter(d => d.status === "open" && d.demandID === key).length,
    1,
  );
  assert.equal(regionalScans, shards.length * 11);
  assert.equal(globalBaseScans, shards.length * 11);
});


test("a throwing pirate credit defers only its deposit and the pulse reaches its next stage", {
  skip: worldData.available ? false : worldData.reason,
}, async (t) => {
  const runtime = require(path.join(AMBIENT, "livingEconomyRuntime")).createLivingEconomyRuntime();
  const port = runtime._testing.buildPulsePort();
  const pool = port.getCorporationStockLedger().factionResources;
  const state = stateStore.buildDefaultState();
  const corp = 1000134, stationID = 60014944, now = 1_800_000_000_000;
  const make = (id, plan) => ({ depositID: id, corporationID: corp, destinationStationID: stationID,
    assignedFlightID: id, createdAtMs: now, status: "pending", ore: [{ typeID: 1230, quantity: 1000 }],
    ...(plan ? { pirateOreSettlement: { corporationID: corp, stationID, token: `pirate-ore:${id}`,
      keptItems: [{ typeID: 1230, quantity: 400 }], soldItems: [{ typeID: 1230, quantity: 600, unitPrice: 5 }], amount: 3000 } } : {}) });
  state.miningDeposits = { bad: make("bad", true), good: make("good", false) };
  runtime._testing.setRuntimeStateForTest(state, now);
  const credit = pool.credit, canCreditAt = pool.canCreditAt, receipt = pool.getOperation;
  pool.getOperation = () => null;
  // #254/#264 owner, 3 Oct 2026: "Refine all ore". Both deposits retain all ore. Keep the
  // first credit broken while proving the second still reaches custody.
  pool.canCreditAt = (_corporationID, destination) => destination === stationID;
  let healthyCredits = 0;
  pool.credit = details => {
    if (details.token === "pirate-ore:bad") throw new Error("fixture credit unavailable");
    healthyCredits++; return { success: true };
  };
  t.after(() => { pool.credit = credit; pool.canCreditAt = canCreditAt; pool.getOperation = receipt; });
  const registry = createPulseRegistry({ portKeys: [] });
  registry.register({ id: "settle", order: 1, run: () => runtime._testing.processPendingMiningDeposits(
    { flights: {} }, new Map(), now) });
  let reachedIndustry = 0;
  registry.register({ id: "industry", order: 2, run: () => { reachedIndustry++; } });
  await registry.run({ runStage: (_name, run) => run() });
  assert.equal(reachedIndustry, 1);
  assert.equal(state.miningDeposits.bad.status, "pending");
  assert.equal(state.miningDeposits.bad.lastError, "fixture credit unavailable");
  assert.equal(state.miningDeposits.good.status, "delivered");
  assert.equal(state.metrics.miningDepositSettlementFailures, 1);
  assert.equal(state.stageFailures.miningSettlement.failures, 1);
  assert.equal(state.stageFailures.miningSettlement.failuresSinceBoot, 1);
  assert.equal(state.stageFailures.miningSettlement.lastFailure.itemID, "bad");
  assert.equal(runtime.getStatus().stageFailures.miningSettlement.failuresSinceBoot, 1,
    "the live diagnostic binding exposes failures since the server boot");
  assert.equal(state.procurement.factions[500012].miningIncomeISK || 0, 0);
  assert.equal(healthyCredits, 1);
  // Count retry failures, suppress duplicate warnings inside the minute.
  pool.canCreditAt = () => true;
  await registry.run({ runStage: (_name, run) => run() });
  assert.equal(reachedIndustry, 2);
  assert.equal(state.metrics.miningDepositSettlementFailures, 2);
  assert.equal(state.stageFailures.miningSettlement.failures, 2);
  assert.equal(state.stageFailures.miningSettlement.failuresSinceBoot, 2);
  assert.equal(state.stageFailures.miningSettlement.suppressedWarnings, 1);
  assert.equal(healthyCredits, 1, "delivered custody is not repeated on retry");
});

test("one failed shipyard import leaves another faction's committed receipt intact across restart", async () => {
  const stations=[{stationID:10,name:"Healthy yard"},{stationID:20,name:"Blocked yard"}];
  const warnings=[], balances=new Map(), receipts=new Set();
  let fail=true;
  const runtime=require(path.join(AMBIENT,"livingEconomyRuntime")).createLivingEconomyRuntime({
    config:{livingEconomyFactionShipyardEnabled:true,xEveEnabled:false},
    log:{warn:message=>warnings.push(message)},
    catalog:{...catalog,STATIONS:stations,isPirateFactionHull:id=>[111,112].includes(id),
      getGood:typeID=>({typeID,priceAnchor:1}),getPirateFactionID:id=>id===111?500012:500014,
      getFactionShipyardStations:factionID=>[stations[factionID===500012?0:1]]},
    marketDaemonClient:{call:async (method,{adjustments})=>{
      assert.equal(method,"AdjustSeedStocks");const results=[];
      for(const row of adjustments){
        if(fail&&row.type_id===112)throw Error("one yard unavailable");
        const key=`${row.station_id}:${row.type_id}`, applied=!receipts.has(row.adjustment_id);
        if(applied){receipts.add(row.adjustment_id);balances.set(key,(balances.get(key)||0)+(row.new_quantity||row.delta_quantity));}
        results.push({station_id:row.station_id,type_id:row.type_id,quantity:balances.get(key),price:1,applied});
      }
      return results;
    }},
  });
  const state=stateStore.buildDefaultState(), now=1_800_000_000_000;
  state.replacementDemands={good:{demandID:"good",shipTypeID:111,status:"pending",createdAtMs:now,
    requirements:[{typeID:111,quantity:2}]},bad:{demandID:"bad",shipTypeID:112,status:"pending",createdAtMs:now,
    requirements:[{typeID:112,quantity:1}]}};
  runtime._testing.setRuntimeStateForTest(state,now);
  const stock=new Map();
  await runtime._testing.buildPulsePort().replenishFactionShipyards(stock,now);
  assert.equal(balances.get("10:111"),2);assert.equal(balances.get("20:112")||0,0);
  assert.equal(receipts.size,1);assert.equal(state.factionShipyardSeedCounters["10:111"],1);
  assert.equal(state.factionShipyardSeedCounters["20:112"],undefined);
  assert.match(warnings[0],/WARNING: STALLED stage=factionShipyard item=20:112: one yard unavailable/);
  assert.equal(state.stageFailures.factionShipyard.failures,1);
  assert.equal(stateStore.writeState(state,{force:true,fullRewrite:true}).success,true);
  assert.equal(stateStore.flushDurably().success,true);
  const restarted=stateStore.readState();
  assert.deepEqual(restarted.stageFailures,state.stageFailures);
  runtime._testing.setRuntimeStateForTest(restarted,now);fail=false;
  await runtime._testing.buildPulsePort().replenishFactionShipyards(stock,now+1);
  await runtime._testing.buildPulsePort().replenishFactionShipyards(stock,now+2);
  assert.equal(balances.get("10:111"),2);assert.equal(balances.get("20:112"),1);assert.equal(receipts.size,2);
});

test("a shipyard token that collides is moved on to a fresh sequence instead of wedging its counter", async () => {
  const stations = [{ stationID: 10, name: "Healthy yard" }, { stationID: 20, name: "Colliding yard" }];
  const balances = new Map(), receipts = new Set(), seen = [];
  const runtime = require(path.join(AMBIENT, "livingEconomyRuntime")).createLivingEconomyRuntime({
    config: { livingEconomyFactionShipyardEnabled: true, xEveEnabled: false },
    log: { warn() {} },
    catalog: { ...catalog, STATIONS: stations, isPirateFactionHull: id => [111, 112].includes(id),
      getGood: typeID => ({ typeID, priceAnchor: 1 }), getPirateFactionID: id => id === 111 ? 500012 : 500014,
      getFactionShipyardStations: factionID => [stations[factionID === 500012 ? 0 : 1]] },
    marketDaemonClient: { call: async (method, { adjustments }) => {
      const results = [];
      for (const row of adjustments) {
        if (row.type_id === 112) seen.push(row.adjustment_id);
        // The first token minted for the colliding yard was committed with other content.
        if (row.type_id === 112 && row.adjustment_id === seen[0]) {
          throw Error("seed stock adjustment id was already used with a different request");
        }
        const key = row.station_id + ":" + row.type_id, applied = !receipts.has(row.adjustment_id);
        if (applied) { receipts.add(row.adjustment_id); balances.set(key, (balances.get(key) || 0) + (row.new_quantity || row.delta_quantity)); }
        results.push({ station_id: row.station_id, type_id: row.type_id, quantity: balances.get(key), price: 1, applied });
      }
      return results;
    } },
  });
  const state = stateStore.buildDefaultState(), now = 1_800_000_000_000;
  state.replacementDemands = {
    good: { demandID: "good", shipTypeID: 111, status: "pending", createdAtMs: now, requirements: [{ typeID: 111, quantity: 2 }] },
    bad: { demandID: "bad", shipTypeID: 112, status: "pending", createdAtMs: now, requirements: [{ typeID: 112, quantity: 1 }] } };
  runtime._testing.setRuntimeStateForTest(state, now);
  const stock = new Map(), port = runtime._testing.buildPulsePort();
  await port.replenishFactionShipyards(stock, now);
  assert.equal(balances.get("10:111"), 2, "the healthy yard is not held back by the colliding one");
  assert.equal(state.factionShipyardSeedCounters["20:112"], 1, "the colliding counter moved to a fresh sequence");
  assert.equal(state.metrics.factionShipyardSeedCollisionRetries, 1);
  await port.replenishFactionShipyards(stock, now + 1);
  assert.equal(new Set(seen).size, 2, "the retry mints a new token");
  assert.notEqual(seen.at(-1), seen[0]);
  assert.equal(balances.get("20:112"), 1);
  assert.equal(state.metrics.factionShipyardSeedCollisionRetries, 1);
});
