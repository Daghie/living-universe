"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const idle = require("../src/_secondary/manufacturerIdleState");
const bridge = require("../src/space/npc/ambientTraffic/manufacturerIndustryIdentityBridge");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const { collectionFixture } = require("./helpers/manufacturerCollection");

test("old saves load with pending evidence and unknown age, preserving their existing data", () => {
  const raw = { industryPilots: { old: { pilotID: 1, stationID: 100, history: ["kept"] } } };
  const before = structuredClone(raw);
  const restored = stateStore._testing.normalizeState(raw);
  assert.deepEqual(raw, before);
  assert.deepEqual(restored.industryPilots.old, {
    ...raw.industryPilots.old, idleReason: "AWAITING_SCHEDULER", idleSinceMs: 0,
  });
  assert.equal(restored.schemaVersion, stateStore.buildDefaultState().schemaVersion);
});

test("unknown and invalid timestamps remain zero; only a changed observed reason starts a new age", () => {
  const row = {};
  assert.deepEqual(idle.read(row), { idleReason: "AWAITING_SCHEDULER", idleSinceMs: 0 });
  idle.record(row, "NO_INPUTS_AT_WORKPLACE", 100);
  assert.equal(row.idleSinceMs, 0);
  idle.record(row, "NO_INPUTS_AT_WORKPLACE", 200);
  assert.equal(row.idleSinceMs, 0);
  idle.record(row, "AWAITING_DATACORES", 300);
  assert.equal(row.idleSinceMs, 300);
  idle.record(row, "AWAITING_DATACORES", 400);
  assert.equal(row.idleSinceMs, 300);
  assert.deepEqual(idle.read({ idleReason: "invalid", idleSinceMs: 123 }), {
    idleReason: "AWAITING_SCHEDULER", idleSinceMs: 0,
  });
  assert.equal(idle.read({ idleReason: "WORKING", idleSinceMs: Infinity }).idleSinceMs, 0);
});

function traveller(f, previous = null) {
  const actor = { ...f.actor, homeStationID: 100, homeSystemID: 1, pilot: { characterID: 1 } };
  return bridge.buildPilotRow(actor, previous, {
    stationByID: new Map([[100, { stationID: 100, production: { basic: 1 } }]]),
  });
}

function observe(row, now, job = null) {
  const recorder = idle.createRecorder(now);
  recorder.notePilot(row, true, row.manufacturerIdentityID);
  recorder.evaluated(row.stationID);
  if (job) recorder.noteJob(job);
  recorder.finish();
}

test("an actual research departure records TRAVELLING through identity sync and restart; return ends it", () => {
  const f = collectionFixture();
  f.credit([{ typeID: 10, quantity: 2 }, { typeID: 11, quantity: 3 }]);
  f.service.tick(10);
  assert.equal(f.flight.manufacturerTrip.status, "outbound");
  assert.deepEqual(f.actor.manufacturerResearchTravel, { id: f.flight.manufacturerTrip.id, startedAtMs: 10 });
  let row = traveller(f);
  observe(row, 20, { jobID: "remote-running", pilotID: row.pilotID,
    manufacturerIdentityID: row.manufacturerIdentityID, status: "running", startedAtMs: 1 });
  assert.equal(row.idleReason, "TRAVELLING", "the person's journey remains visible while an installed line runs");
  assert.equal(row.idleSinceMs, 10);
  const savedRow = JSON.parse(JSON.stringify(row));
  f.restart(20); f.service.tick(20);
  row = traveller(f, savedRow);
  observe(row, 21);
  assert.equal(row.idleReason, "TRAVELLING");
  assert.equal(row.idleSinceMs, 10);
  f.plans([]);
  const returnedAt = f.until(() => f.flight.lastManufacturerTrip?.status === "delivered", 21);
  assert.equal(f.actor.manufacturerResearchTravel, undefined);
  row = traveller(f, row);
  observe(row, returnedAt);
  assert.equal(row.idleReason, "NOTHING_TO_BUILD");
  assert.equal(row.idleSinceMs, returnedAt);
});

test("a refused departure remains at work; a lost research hull clears the travel receipt", () => {
  const f = collectionFixture();
  f.credit([{ typeID: 10, quantity: 2 }, { typeID: 11, quantity: 3 }]);
  f.checkpoint(() => false); f.service.tick(10);
  assert.equal(f.flight.manufacturerTrip.status, "planned");
  assert.equal(f.actor.manufacturerResearchTravel, undefined);
  f.checkpoint(() => true); f.service.tick(20);
  assert.equal(f.actor.manufacturerResearchTravel.startedAtMs, 20);
  assert.equal(f.service.lose(f.actor, { lossID: "lost", lostIssueToken: "issued-heron" }, 30), true);
  assert.equal(f.actor.manufacturerResearchTravel, undefined);
});

test("a resumed old journey with no departure time reports TRAVELLING with unknown age", () => {
  const row = { pilotID: 1, stationID: 100, manufacturerResearchTravel: { id: "old-trip", startedAtMs: 0 } };
  observe(row, 100);
  assert.deepEqual(idle.read(row), { idleReason: "TRAVELLING", idleSinceMs: 0 });
  observe(row, 200);
  assert.equal(row.idleSinceMs, 0);
});

test("an unplanned region retains its last refusal, but cannot retain a finished WORKING stamp", () => {
  const row = { pilotID: 1, stationID: 100 };
  idle.record(row, "NO_INPUTS_AT_WORKPLACE", 10);
  const record = idle.createRecorder(20);
  record.notePilot(row, true, ""); record.finish();
  assert.equal(row.idleReason, "NO_INPUTS_AT_WORKPLACE");
  idle.record(row, "WORKING", 30);
  const after = idle.createRecorder(40);
  after.notePilot(row, true, ""); after.finish();
  assert.deepEqual(idle.read(row), { idleReason: "AWAITING_SCHEDULER", idleSinceMs: 40 });
});

test("pending output belongs to its exact identity; other Manufacturers keep their workplace reason", () => {
  const first = { pilotID: 1, stationID: 100 }, second = { pilotID: 2, stationID: 100 };
  const recorder = idle.createRecorder(10);
  recorder.notePilot(first, true, "manufacturer:first");
  recorder.notePilot(second, true, "manufacturer:second");
  recorder.noteJob({ jobID: "pending-output", pilotID: 999,
    manufacturerIdentityID: "manufacturer:first", status: "output_pending" });
  recorder.decision(100, 34, "NO_INPUTS_AT_WORKPLACE", 10);
  recorder.finish();
  assert.equal(first.idleReason, "JOB_PENDING");
  assert.equal(second.idleReason, "NO_INPUTS_AT_WORKPLACE");
});

// read() shows an unknown code as AWAITING_SCHEDULER, so a misspelt literal would
// pass silently. Every reason the industry walks hand the recorder must be listed.
test("every idle reason the industry walks record is a known reason", () => {
  const source = require("node:fs").readFileSync(
    require.resolve("../src/space/npc/ambientTraffic/livingEconomyIndustry"), "utf8");
  const calls = [...source.matchAll(/idleRecorder\??\.(?:decision|candidate|noteJob)\(([\s\S]*?)\);/g)];
  const used = new Set(calls.flatMap(([, args]) =>
    [...args.replace(/[!=]==\s*"[A-Z_]+"/g, "").matchAll(/"([A-Z_]+)"/g)].map(match => match[1])));
  assert.ok(calls.length > 10 && used.size > 3, "the recorder calls were found");
  assert.deepEqual([...used].filter(reason => !idle.REASONS.includes(reason)), []);
});
