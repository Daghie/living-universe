"use strict";

// b31 save-fence P3b F3/F4/F10 (R19, audit findings 3, 4, 10): once pending fences are routine, three catches counted them as
// failures. A pending (the fence is owed, the work is committed or retryable) must not bump failure counters, set a minute of
// backoff, or WARN as a failed lane.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { processIntake } = require("../src/space/npc/ambientTraffic/livingFactionMarketIntake");
const persistence = require("../src/_secondary/persistencePending");

const root = path.join(__dirname, "..", "src");
const read = rel => fs.readFileSync(path.join(root, rel), "utf8");

function intakeFixture(creditIntake) {
  const intent = { token: `intake-${Math.random()}`, stationID: 60001, items: [{ typeID: 34, quantity: 5 }], status: "pending" };
  const pending = { [intent.token]: intent };
  const calls = { credit: 0, failures: [] };
  const ledger = { factionResources: { pendingIntakes: () => ({ ...pending }), saveIntake() {},
    creditIntake: details => { calls.credit += 1; return creditIntake(details); } } };
  const args = { ledger, catalog: { getStation: () => ({ stationID: 60001 }), getGood: () => ({ typeID: 34 }) }, stockMap: new Map(),
    adjustStock: async () => ({ success: true }), nowMs: 1000, reportFailure: (...row) => calls.failures.push(row) };
  return { args, calls };
}

test("F4: a pending fence in creditIntake is retried on the next pulse - no 60 s backoff, no reported failure", async () => {
  const f = intakeFixture(() => { throw persistence.pendingError({ pending: true }, "DEPLOYMENT_STOCK_FENCE_PENDING"); });
  await processIntake(f.args);
  await processIntake({ ...f.args, nowMs: 2000 });
  assert.equal(f.calls.credit, 2, "the second pulse tried again (a faulted intake would be skipped for 60 s)");
  assert.equal(f.calls.failures.length, 0, "pending is not a reported failure");
});

test("F4: a real failure still backs off for the fault window (guard)", async () => {
  const f = intakeFixture(() => { throw new Error("FACTION_CREDIT_FAILED"); });
  await processIntake(f.args);
  await processIntake({ ...f.args, nowMs: 2000 });
  assert.equal(f.calls.credit, 1, "backed off: not retried at +1 s");
});

test("F3 (source pin): settlementFailed returns before counting when the error is a pending fence", () => {
  const runtime = read("space/npc/ambientTraffic/livingEconomyRuntime.js").replace(/\r\n/g, "\n");
  const at = runtime.indexOf("const settlementFailed = (deposit, error) => {");
  assert.ok(at > 0, "settlementFailed present");
  const body = runtime.slice(at, at + 1800);
  const pendingReturn = body.indexOf("if (isFencePending(error)) return;"), counted = body.indexOf("deposit.lastUpdatedAtMs = nowMs;");
  assert.ok(pendingReturn > 0 && counted > pendingReturn, `the pending return (${pendingReturn}) comes before the counters (${counted})`);
  assert.ok(body.indexOf("miningDepositSettlementFailures") > pendingReturn, "the failure counter is bumped only after it");
});

test("F10 (source pin): a pending lane accrual retries in a second without a failure count or report", () => {
  const index = read("_secondary/planetaryOperators/index.js").replace(/\r\n/g, "\n");
  const catchAt = index.indexOf("// b31 P3b F10");
  assert.ok(catchAt > 0, "F10 branch present");
  const fail = index.indexOf("work.failures++", catchAt);
  const branch = index.slice(catchAt, fail);
  assert.match(branch, /isPending\(error\)/);
  assert.match(branch, /entry\.dueAtMs = nowMs \+ 1000;/);
  assert.match(branch, /continue;/);
});

// F7 (R19 audit #7): modules' own *_PENDING waiting states carry the pending flag, so failItem skips them instead of counting
// a failure + STALLED WARN. (Names only before; behavioural row on the helper, source pins on the three throw sites.)
test("F7: namedPending carries the pending flag and keeps its name; failItem skips it", () => {
  assert.equal(typeof persistence.namedPending, "function");
  const error = persistence.namedPending("MINING_REFIT_DELIVERY_PENDING");
  assert.equal(error.message, "MINING_REFIT_DELIVERY_PENDING");
  assert.equal(persistence.isPending(error), true);
  const { failItem } = require("../src/_secondary/economyFailureIsolation");
  const state = {}, reported = [];
  failItem(state, "miningRefitRequests", { demandID: "d1" }, error, 1000, (...row) => reported.push(row));
  assert.equal(reported.length, 0, "a pending-typed waiting state is not reported as a failure");
});

test("F7-1 (source pins): the mining refit waits quietly ONLY on the owed deferral; the hauler move-up only on a pending issue result", () => {
  const refit = read("_secondary/miningRefitRequests.js");
  assert.equal((refit.match(/throw waitOrFail\(demand, "MINING_REFIT_(STAGED_STOCK_RETURN|DELIVERY)_PENDING"\)/g) || []).length, 2);
  assert.match(refit, /d\.creditOwed\?\.\(demand\) === true\s*\? require\("\.\/persistencePending"\)\.namedPending\(name\) : Error\(name\)/);
  const hauler = read("_secondary/haulerMoveup.js");
  assert.match(hauler, /isPending\(issued\) \? persistencePending\.namedPending\("HAULER_MOVEUP_ISSUE_PENDING"\)\s*: Error\(issued\.errorMsg \|\| "HAULER_MOVEUP_ISSUE_FAILED"\)/);
});

test("F7-1: creditDemand remembers an OWED deferral (quiet wait) and forgets it; a real refusal is not an owed deferral", () => {
  const { creditDemand, owedDeferral } = require("../src/space/npc/ambientTraffic/livingDeploymentSettlement");
  const demand = () => ({ demandID: "D", createdAtMs: 1, status: "fulfilled", corporationID: 5, stationID: 60001, shipTypeID: 587,
    requirements: [{ typeID: 34, quantity: 1 }], fulfilledQuantities: { 34: 1 } });
  let owed = true;
  const ledger = { deployments: { credit: () => ({ success: true }) }, stockOwedMark: () => (owed ? { epoch: 1 } : null) };
  const waiting = demand();
  assert.equal(creditDemand(ledger, waiting, 1000), false);
  assert.equal(owedDeferral(waiting), true, "deferred because the fence is owed");
  owed = false;
  assert.equal(creditDemand(ledger, waiting, 2000), true);
  assert.equal(owedDeferral(waiting), false, "cleared once credited");
  const refused = demand();
  assert.equal(creditDemand({ deployments: { credit: () => ({ success: false }) } }, refused, 1000), false);
  assert.equal(owedDeferral(refused), false, "a refusal is NOT a quiet wait");
  const pendingResult = demand();
  assert.equal(creditDemand({ deployments: { credit: () => ({ success: false, pending: true, busy: true }) } }, pendingResult, 1000), false);
  assert.equal(owedDeferral(pendingResult), true, "a credit result that is itself pending is an owed deferral (quiet wait)");
  const invalid = { ...demand(), status: "open" };
  assert.equal(creditDemand(ledger, invalid, 1000), false);
  assert.equal(owedDeferral(invalid), false, "an unfulfilled demand is not an owed deferral");
});

test("F13 (source pin): a fulfilled replacement demand is marked dirty BEFORE its stock credit can throw a pending fence", () => {
  const runtime = read("space/npc/ambientTraffic/livingEconomyRuntime.js").replace(/\r\n/g, "\n");
  const at = runtime.indexOf('demand.status = "fulfilled";');
  assert.ok(at > 0);
  const window = runtime.slice(at, at + 2600);
  const dirty = window.indexOf('markEconomyDirty("replacementDemands", demand);'), credit = window.indexOf("creditCorporationStockForDemand(demand, nowMs);");
  assert.ok(dirty > 0 && credit > 0 && dirty < credit, `dirty (${dirty}) before credit (${credit})`);
});
