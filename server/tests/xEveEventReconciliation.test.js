"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const bridge = require(path.join(repoRoot, "server/src/services/xEve/xEveEventBridge"));
const { XEveRuntime } = require(path.join(repoRoot, "server/src/services/xEve/xEveRuntime"));
const {
  createMemoryRepository,
  createStateStore,
} = require(path.join(repoRoot, "server/src/services/xEve/xEveState"));

function event(eventID, marker) {
  return {
    eventID,
    kind: "industry_job_started",
    occurredAtMs: 2_000 + marker,
    marker,
  };
}

test("X-Eve can distinguish an available identity, a replay, and a payload conflict", () => {
  const stateStore = createStateStore({ repo: createMemoryRepository() });
  assert.equal(stateStore.ensureInitialized(1_000).success, true);
  const runtime = new XEveRuntime({
    options: { enabled: true },
    stateStore,
    clock: () => 3_000,
  });
  const raw = bridge._testing.buildLivingEconomyIngestRequest(
    event("LEE-00000007", 7),
    1_234,
  );

  assert.equal(runtime.inspectEventIdentity(raw).status, "available");
  assert.equal(runtime.ingestEvent(raw, { force: true, nowMs: 3_000 }).success, true);
  assert.equal(runtime.inspectEventIdentity(raw).status, "replay");
  const conflict = runtime.inspectEventIdentity({
    ...raw,
    payload: { ...raw.payload, marker: 99 },
  });
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.errorMsg, "X_EVE_EVENT_CONFLICT");
  assert.deepEqual(runtime.getLivingEconomyEventIdentityWatermark(1_234), {
    success: true,
    maximumEventNumber: 7,
    identities: 1,
  });
});

test("journal reconciliation durably rekeys only conflicting source events", () => {
  let journal = {
    sourceEpochMs: 1_234,
    events: [event("LEE-00000001", 1), event("LEE-00000002", 2)],
  };
  const ingested = [];
  const runtimeModule = {
    inspectEventIdentity(raw) {
      if (raw.sourceEventID.endsWith("LEE-00000001")) {
        return { success: true, status: "replay" };
      }
      if (raw.sourceEventID.endsWith("LEE-00000002")) {
        return { success: true, status: "conflict", errorMsg: "X_EVE_EVENT_CONFLICT" };
      }
      return { success: true, status: "available" };
    },
    getLivingEconomyEventIdentityWatermark() {
      return { success: true, maximumEventNumber: 112, identities: 112 };
    },
    ingestEvent(raw) {
      ingested.push(raw);
      return raw.sourceEventID.endsWith("LEE-00000001")
        ? { success: true, replayed: true }
        : { success: true, replayed: false };
    },
    flushDurably() {
      return { success: true };
    },
  };
  const journalProvider = {
    getEventJournal() {
      return structuredClone(journal);
    },
    rekeySourceJournalEvents(replacements, options) {
      assert.deepEqual(replacements, { "LEE-00000002": "LEE-00000113" });
      assert.equal(options.sourceEpochMs, 1_234);
      journal = {
        ...journal,
        events: journal.events.map((row) => replacements[row.eventID]
          ? { ...row, eventID: replacements[row.eventID] }
          : row),
      };
      return { success: true, rekeyed: 1, replacements };
    },
  };

  bridge._testing.resetCircuit();
  bridge._testing.setRuntimeModule(runtimeModule);
  const result = bridge.reconcileRecentLivingEconomyEvents({
    force: true,
    sourceAlreadyDurable: true,
    journalProvider,
    nowMs: 4_000,
  });

  assert.equal(result.success, true);
  assert.equal(result.data.replayed, 1);
  assert.equal(result.data.accepted, 1);
  assert.deepEqual(
    ingested.map((raw) => raw.sourceEventID),
    [
      "epoch:1234:LEE-00000001",
      "epoch:1234:LEE-00000113",
    ],
  );
  bridge._testing.resetCircuit();
  bridge._testing.setRuntimeModule(null);
});
