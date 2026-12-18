"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const inspector = require("../src/space/npc/ambientTraffic/livingUniverseInspector");

// Four pilots: two pirate tacklers (scrambler), a pirate gunboat, an empire hauler. The module reader is the caller's;
// here it reads a table, as the monitor's reads the doctrine and the live fit.
const FITS = {
  a1: ["Warp Scrambler I", "Light Missile Launcher I"],
  a2: ["Warp Scrambler II", "Expanded Probe Launcher I"],
  a3: ["Heavy Missile Launcher I"],
  a4: ["Cargo Expander I"],
};
function build() {
  const state = {
    flights: {
      f1: { flightID: "f1", currentSystemID: 100, homeCorporationName: "Angel Cartel", materialized: true, phase: "roaming" },
      f2: { flightID: "f2", currentSystemID: 200, homeCorporationName: "Guristas", materialized: false, phase: "roaming" },
      f3: { flightID: "f3", currentSystemID: 100, homeCorporationName: "Angel Cartel", materialized: false, phase: "roaming" },
      f4: { flightID: "f4", currentSystemID: 100, homeCorporationName: "Sarum", materialized: false, phase: "docked" },
    },
    actors: {
      a1: { actorID: "a1", flightID: "f1", role: "highsec_pirate", shipTypeID: 1 },
      a2: { actorID: "a2", flightID: "f2", role: "highsec_pirate", shipTypeID: 2 },
      a3: { actorID: "a3", flightID: "f3", role: "highsec_pirate", shipTypeID: 3 },
      a4: { actorID: "a4", flightID: "f4", role: "hauler", shipTypeID: 4 },
    },
  };
  const deps = { shipTypeIDOf: a => a.shipTypeID };
  const ids = options => inspector.listPilots(state, deps, {
    moduleNamesOf: actor => FITS[actor.actorID], ...options,
  }).pilots.map(p => p.actor.actorID).sort();
  return { state, ids, list: options => inspector.listPilots(state, deps, { moduleNamesOf: a => FITS[a.actorID], ...options }) };
}

test("a module name finds every pilot whose fit carries it, any meta level, any case", () => {
  const { ids } = build();
  assert.deepEqual(ids({ module: "warp scrambler" }), ["a1", "a2"]);
  assert.deepEqual(ids({ module: "WARP SCRAMBLER II" }), ["a2"]);
  assert.deepEqual(ids({ module: "probe launcher" }), ["a2"]);
  assert.deepEqual(ids({ module: "no such module" }), []);
  assert.deepEqual(ids({}), ["a1", "a2", "a3", "a4"], "no module filter leaves everyone");
});

test("it combines with the other filters: role, corporation, system, presence, text", () => {
  const { ids } = build();
  assert.deepEqual(ids({ module: "scrambler", corporation: "Guristas" }), ["a2"]);
  assert.deepEqual(ids({ module: "scrambler", systemID: 100 }), ["a1"]);
  assert.deepEqual(ids({ module: "scrambler", presence: "real" }), ["a1"]);
  assert.deepEqual(ids({ module: "scrambler", presence: "virtual" }), ["a2"]);
  assert.deepEqual(ids({ module: "launcher", role: "highsec_pirate" }), ["a1", "a2", "a3"]);
  assert.deepEqual(ids({ module: "launcher", role: "hauler" }), []);
  assert.deepEqual(ids({ module: "scrambler", text: "a2" }), ["a2"]);
  assert.deepEqual(ids({ module: "scrambler", text: "a3" }), []);
});

test("the dropdown facets follow the module, and the counts stay whole across pages", () => {
  const { list } = build();
  const result = list({ module: "scrambler", limit: 1 });
  assert.equal(result.matched, 2);
  assert.equal(result.pilots.length, 1);
  assert.deepEqual(result.facets.corporations, ["Angel Cartel", "Guristas"], "the haulers' corporation is not offered");
  const second = list({ module: "scrambler", limit: 1, offset: 1 });
  assert.notEqual(second.pilots[0].actor.actorID, result.pilots[0].actor.actorID);
});

test("the system histogram counts the same set as the table", () => {
  const { list } = build();
  const result = list({ module: "scrambler", includeSystems: true, limit: 1 });
  assert.equal(result.matched, 2);
  assert.deepEqual(result.systems.map(s => s.systemID).sort(), [100, 200]);
});

test("without a reader, or with a reader that throws, a module search matches nobody", () => {
  const { state } = build();
  assert.equal(inspector.listPilots(state, {}, { module: "scrambler" }).matched, 0);
  assert.equal(inspector.listPilots(state, {}, { module: "scrambler", moduleNamesOf: () => { throw new Error("x"); } }).matched, 0);
});
