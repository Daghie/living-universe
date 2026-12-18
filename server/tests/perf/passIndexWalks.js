"use strict";
// L13 (PLAN-perf-scale 19 Nov 2026): what the per-pass whole-flight walks cost.
// Run alone in the capped evidence runner. Synthetic world: flight shapes and
// counts follow the 5k b28 runs (~1,650 flights, a third of them miners), scaled
// by POP (1 = 5k, 2 = 10k, 4 = 20k). It times the walk shapes, not a live tick.
require("../helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs");
const { performance } = require("node:perf_hooks");
const { createMiningBeltDispatch } = require("../../src/_secondary/miningBeltDispatch");

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

function world(scale, seed = 7) {
  const random = rng(seed), pick = list => list[Math.floor(random() * list.length)];
  const systems = Array.from({ length: 400 }, (_, i) => 30000001 + i);
  const belts = new Map(systems.map((id, i) => [id, Array.from({ length: i % 7 === 0 ? 0 : 3 + (i % 9) },
    (_, b) => ({ itemID: 40000000 + i * 20 + b, position: { x: b, y: 0, z: 0 }, typeID: 15 }))]));
  const routes = new Map();
  for (const systemID of systems) {
    const list = belts.get(systemID);
    routes.set(`duty:${systemID}`, { routeID: `duty:${systemID}`, kind: "duty", systemID, stationID: 60000000 + systemID,
      dutyAnchorID: list.length ? list[0].itemID : 0, resourceFamily: "ore", systemIDs: [systemID],
      systems: [{ solarSystemID: systemID }], station: { itemID: 1 }, dutyAnchor: list[0] || null,
      endpointStationIDs: [60000000 + systemID], label: "duty", corporationID: 1000001, factionID: 500001 });
  }
  const routeIDs = [...routes.keys()];
  const flights = {};
  const count = Math.round(1650 * scale);
  for (let i = 0; i < count; i++) {
    const miner = random() < 0.35, systemID = pick(systems), routeID = `duty:${systemID}`;
    const phase = pick(["docked", "docked", "docked", "duty", "virtual_duty_departure", "virtual_duty_return", "travel"]);
    const flight = { flightID: `lu-flight-${i}`, family: miner ? "miner" : pick(["hauler", "escort", "convoy", "patrol", "trader"]),
      phase, currentSystemID: systemID, routeID: miner ? routeID : pick(routeIDs), actorIDs: random() < 0.6 ? [i * 3] : [i * 3, i * 3 + 1],
      homeCorporationID: 1000000 + (i % 40), homeFactionID: 500001 + (i % 4), materialized: random() < 0.04,
      entityIDs: [], resourceFamily: "ore", rung: 3, roleSequence: ["escort"], replacementDemandIDs: [] };
    if (miner && phase !== "docked") {
      const list = belts.get(systemID);
      if (list.length) flight.miningManifest = { systemID, beltID: pick(list).itemID, resourceFamily: "ore",
        ore: [{ typeID: 1230, quantity: 100 }], startedAtMs: 1 };
    }
    if (miner && random() < 0.03) flight.lowsecExpedition = { ownerID: `low:${i}`, status: pick(["outbound", "mining", "returning", "complete"]),
      site: { systemID, anchorID: belts.get(systemID)[0]?.itemID || 1, resourceFamily: "ore" } };
    if (miner && random() < 0.02) flight.knownSpaceIceExpedition = { ownerID: `ice:${i}`, status: pick(["outbound", "mining", "complete"]),
      site: { systemID, siteID: 9000 + i, generatedResourceSite: true, resourceFamily: "ice" }, resourceFamily: "ice" };
    flights[flight.flightID] = flight;
  }
  return { systems, belts, routes, flights };
}

function dispatchFor(w) {
  return createMiningBeltDispatch({ flights: () => w.flights, route: flight => w.routes.get(flight.routeID),
    belts: id => [...(w.belts.get(Number(id)) || [])], mineables: () => [], snapshots: () => [], compatible: () => true });
}

function time(fn, repeat) {
  for (let i = 0; i < 5; i++) fn();
  const samples = [];
  for (let i = 0; i < repeat; i++) {
    const start = performance.now(); fn(); samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return { p50: +samples[Math.floor(repeat / 2)].toFixed(4), p90: +samples[Math.floor(repeat * 0.9)].toFixed(4) };
}

function measure(scale) {
  const w = world(scale), dispatch = dispatchFor(w);
  const ore = [...w.routes.values()].filter(route => route.dutyAnchorID);
  let sink = 0;
  const rows = {
    flights: Object.keys(w.flights).length,
    beltIndexBuild: time(() => dispatch.withPass(() => dispatch.use(pass => {
      sink += pass.canUse({ ...ore[0], dutyAnchorID: ore[0].dutyAnchorID }, w.flights["lu-flight-0"]) ? 1 : 0;
    })), 60),
    walkMaterialized: time(() => {
      for (const flight of Object.values(w.flights)) if (flight && flight.materialized === true) sink++;
    }, 200),
    walkLowsec: time(() => {
      for (const flight of Object.values(w.flights)) { const op = flight.lowsecExpedition; if (!op) continue; sink++; }
    }, 200),
    walkIce: time(() => {
      for (const flight of Object.values(w.flights)) { const op = flight.knownSpaceIceExpedition; if (!op) continue; sink++; }
    }, 200),
  };
  assert.ok(sink > 0);
  return { scale, ...rows };
}

test("L13 walk and belt-index costs at 5k, 10k and 20k shapes", () => {
  const rows = [1, 2, 4].map(measure);
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify(rows, null, 2));
  console.log(JSON.stringify(rows));
});
