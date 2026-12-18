"use strict";

// Synthetic sensor cost only. No runtime, database, client or played world.
const { performance } = require("node:perf_hooks");
const { createHunterIntel } = require("../server/src/space/npc/hunterIntel");
const { createHunterReportRelay } = require("../server/src/space/npc/ambientTraffic/hunterReportRelay");
const intel = createHunterIntel({ canHunt: (a, b) => a.corporationID !== b.corporationID });
const scene = { systemID: 31_000_005, dynamicEntities: new Map(), staticEntities: [] };
const hunters = [];
for (let id = 1; id <= 32; id++) {
  const entity = { itemID: id, kind: "ship", corporationID: 10, systemID: scene.systemID,
    position: { x: id * 1000, y: 0, z: 0 } };
  scene.dynamicEntities.set(id, entity);
  hunters.push({ entity, controller: {} });
}
for (let id = 33; id <= 1032; id++) scene.dynamicEntities.set(id, {
  itemID: id, kind: "ship", corporationID: 20, typeID: 1,
  position: { x: 1e11 + id * 1e8, y: 0, z: 0 }, signatureRadius: 100,
});
for (let id = 0; id < 80; id++) scene.staticEntities.push({
  itemID: 2000 + id, kind: "station", position: { x: 1e11 + id * 1e9, y: 0, z: 0 },
});
const relay = createHunterReportRelay();
const state = { actors: {}, flights: {} };
for (let id = 0; id < 1250; id++) {
  state.actors[id] = { corporationID: 10 };
  state.flights[id] = { flightID: String(id), actorIDs: [String(id)] };
}
const durations = [];
let maxSamples = 0;
for (let tick = 0; tick < 6000; tick++) {
  const now = tick * 100;
  const start = performance.now();
  for (const { entity, controller } of hunters) intel.update(scene, entity, controller, now);
  state.flights[0].huntReport = intel.latest(hunters[0].controller, now);
  relay(state, now, () => {});
  durations.push(performance.now() - start);
  maxSamples = Math.max(maxSamples, intel.metrics(scene).samples);
}
durations.sort((a, b) => a - b);
console.log(JSON.stringify({ scenario: "10 simulated minutes, 32 hunters, 1000 prey, 80 public locations, 1250 radio recipients",
  ticks: durations.length, maxSamplesPerTick: maxSamples,
  p50Ms: durations[Math.floor(durations.length * 0.5)],
  p95Ms: durations[Math.floor(durations.length * 0.95)],
  maxMs: durations.at(-1),
  caveat: "Synthetic sensor and relay CPU time, excludes world tick, persistence and materialization" }, null, 2));
