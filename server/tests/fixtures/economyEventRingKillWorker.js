"use strict";

// Economy event ring kill -9 worker (b29 L11 step 2a). Real livingEconomyState in the isolated test
// store; no world data.
//   seed            a full ring (+ a partly trimmed oldest chunk), written durably
//   kill-unflushed  20 events added, one save each, SIGKILL before any durable flush
//   kill-durable    the same 20 saves, flushed durably, SIGKILL after it
//   read            the store read back; prints EVIDENCE (the ring's event IDs, the load source)
require("../helpers/testEnv")({ livingEconomy: true });
const store = require("../../src/space/npc/ambientTraffic/livingEconomyState");
const world = require("../helpers/livingWorld");

const mode = String(process.argv[2] || "");
const MARKER = `INTERRUPT economy ring ${mode}`;
const SAVE = { fullRewrite: false, telemetryDirty: false, clocksDirty: false, mineralPolicyDirty: false, dirtyJobsIDs: [] };
const kill = () => { console.log(MARKER); process.kill(process.pid, "SIGKILL"); };
const eventID = n => `LEE-${String(n).padStart(8, "0")}`;
const event = n => ({ eventID: eventID(n), kind: "job_delivered", jobID: `LEJ-${n}`, occurredAtMs: 1_000 + n, quantity: n % 97 });
const RING = store._testing.normalizeState({ events: Array.from({ length: 5000 }, (_u, i) => event(i + 1)) }).events.length;
const evidence = state => console.log(`EVIDENCE ${JSON.stringify({
  ids: state.events.map(row => row.eventID), next: state.nextEventNumber,
  source: store.getPersistenceStatus().source, ring: RING,
})}`);
const must = (result, what) => { if (!result || result.success !== true) throw new Error(`${what}: ${JSON.stringify(result)}`); };

if (mode === "seed") {
  const state = world.buildEconomyState({});
  state.createdAtMs = 1;
  state.updatedAtMs = 10_000;
  const total = RING + 7;
  state.events = Array.from({ length: total }, (_u, i) => event(i + 1)).slice(-RING);
  state.nextEventNumber = total + 1;
  must(store.writeState(state, { fullRewrite: true }), "seed write");
  must(store.flushDurably(), "seed flush");
  evidence(state);
} else if (mode === "kill-unflushed" || mode === "kill-durable") {
  const state = store.readState({});
  for (let step = 0; step < 20; step += 1) {
    state.events.push(event(state.nextEventNumber));
    state.nextEventNumber += 1;
    if (state.events.length > RING) state.events = state.events.slice(-RING);
    state.updatedAtMs += 1000;
    must(store.writeState(state, SAVE), `save ${step}`);
  }
  evidence(state);
  if (mode === "kill-unflushed") kill();
  must(store.flushDurably(), "durable flush");
  kill();
} else if (mode === "read") {
  evidence(store.readState({}));
} else {
  throw new Error(`unknown mode ${mode}`);
}
