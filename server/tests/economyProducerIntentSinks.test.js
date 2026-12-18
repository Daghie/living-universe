"use strict";
// #452 S1a (sink level): the real X-Eve kernel dedupes by sourceEventID, so reusing the journalled ID is ONE effect and a
// re-minted ID (the pre-fix restart duplicate) is a SECOND one. Memory state store only; no world/market DB.
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict");
const { XEveRuntime } = require("../src/services/xEve/xEveRuntime");
const { createStateStore, createMemoryRepository } = require("../src/services/xEve/xEveState");
const bridge = require("../src/services/xEve/xEveEventBridge");
const T0 = 1_700_000_000_000;
const row = (eventID, extra = {}) => ({ eventID, kind: "output", jobID: "frozen-factory", occurredAtMs: 100, quantity: 3, ...extra });
function kernel() {
  const runtime = new XEveRuntime({ stateStore: createStateStore({ repo: createMemoryRepository() }), clock: () => T0,
    monotonicClock: () => 0, options: { enabled: true } });
  runtime.start();
  return runtime;
}
test("452 S1a sink: the journalled ID re-ingested after a restart is ONE effect; a re-minted ID is a second", () => {
  const runtime = kernel();
  const build = event => bridge._testing.buildLivingEconomyIngestRequest(event, 100);
  assert.equal(runtime.ingestEvent(build(row("LEE-00000001")), { nowMs: T0 }).replayed, false);
  const reoffer = runtime.ingestEvent(build(row("LEE-00000001", { producerKey: "a".repeat(40) })), { nowMs: T0 + 5 });
  assert.equal(reoffer.success, true); assert.equal(reoffer.replayed, true, "same ID + same payload (key stripped): replay, no second effect");
  assert.equal(runtime.getSnapshot().scheduler.metrics.receivedEvents, 1);
  // the pre-fix behaviour: the re-offer minted LEE-00000002 for the same logical event
  assert.equal(runtime.ingestEvent(build(row("LEE-00000002")), { nowMs: T0 + 6 }).replayed, false);
  assert.equal(runtime.getSnapshot().scheduler.metrics.receivedEvents, 2, "a new ID is a second effect: the defect #452 fixes");
  runtime.stop();
});

// S1a ledger level: the effect handler derives its transaction from the event's sourceEventID, so the journalled ID is one
// transaction and a re-minted ID is a second payout.
test("452 S1a ledger: the journalled ID posts ONE transaction, a re-minted ID would post a second", () => {
  const { createLedger } = require("../src/services/xEve/xEveLedger");
  const stateStore = createStateStore({ repo: createMemoryRepository() });
  const ledger = createLedger({ stateStore, clock: () => T0 });
  ledger.createAccount({ accountID: "corp:alpha" }); ledger.createAccount({ accountID: "corp:beta" });
  ledger.openBalance({ transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000" });
  const pay = sourceEventID => ledger.transfer({ transactionID: "tx:" + sourceEventID, sourceEventID,
    fromAccountID: "corp:alpha", toAccountID: "corp:beta", amountCents: "100" });
  assert.equal(pay("living-economy:LEE-00000001").success, true);
  assert.equal(pay("living-economy:LEE-00000001").success, true, "the re-offer under the SAME id is accepted as a replay");
  assert.equal(ledger.getAccount("corp:beta").balanceCents, "100", "one payout");
  pay("living-economy:LEE-00000002"); // what the restart re-mint did before #452
  assert.equal(ledger.getAccount("corp:beta").balanceCents, "200", "a new id pays again: the defect");
});

test("452 S1e ack signal: the bridge reports a journal row observed only once the real kernel holds its ingest receipt", () => {
  const runtime = kernel();
  bridge._testing.setRuntimeModule({ hasObservedEvent: (...args) => runtime.hasObservedEvent(...args) });
  try {
    const event = row("LEE-00000007");
    assert.equal(bridge.isLivingEconomyEventObserved(event, 100), false, "not ingested yet");
    runtime.ingestEvent(bridge._testing.buildLivingEconomyIngestRequest(event, 100), { nowMs: T0 });
    assert.equal(bridge.isLivingEconomyEventObserved(event, 100), true, "ingested (live or reconcile replay)");
    assert.equal(bridge.isLivingEconomyEventObserved(row("LEE-00000008"), 100), false, "another row stays unobserved");
  } finally { bridge._testing.setRuntimeModule(null); runtime.stop(); }
});
