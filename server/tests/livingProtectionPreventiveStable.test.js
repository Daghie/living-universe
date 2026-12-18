"use strict";
// #381: an empire miner on duty keeps ONE preventive escort assignment. Fake clock, no world, no wall time.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const employers = require("../src/services/corporation/empireEmployers");

const MIN = 60_000;
function fixture(overrides = {}) {
  const state = { flights: {}, corporateTerritories: { corporations: [] } };
  const systems = { 1: { factionID: 500004, security: 0.9 }, 2: { factionID: 500004, security: 0.9 } };
  const lines = [];
  const blink = { on: false };
  const journeys = {
    pathTo: (a, b) => blink.on ? null : a === b ? [a] : [a, b],
    assign(id, spec) {
      const f = state.flights[id];
      if (f.missionJourney) return { success: false };
      f.missionJourney = { ...spec, status: "outbound" };
      return { success: true };
    },
    divert(id, ownerID, destination) {
      const f = state.flights[id];
      if (f.missionJourney?.ownerID !== ownerID) return { success: false };
      Object.assign(f.missionJourney, { destination, status: "outbound" });
      return { success: true };
    },
    returnHome(id, ownerID) {
      const f = state.flights[id];
      if (f?.missionJourney?.ownerID !== ownerID) return { success: false };
      f.missionJourney = null;
      return { success: true };
    },
  };
  const add = (id, role, employer, phase) => {
    const f = { flightID: id, family: role === "miner" ? "miner" : "escort", routeID: "r", currentSystemID: 1,
      homeCorporationID: employer.corporationID, homeSystemID: 1, operationalBaseStationID: employer.corporationID * 100,
      actorIDs: [id], actors: [{ role, corporationID: employer.corporationID, factionID: employer.factionID,
        homeStationID: employer.corporationID * 100 }], force: 4, phase, nextTransitionAtMs: 0 };
    state.flights[id] = f;
    state.corporateTerritories.corporations.push({ corporationID: employer.corporationID,
      bases: [{ stationID: employer.corporationID * 100, systemID: 1, operatingSystemIDs: [1, 2] }] });
    return f;
  };
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force,
    getCorporationAffiliation: () => ({ factionID: 500004 }), available: f => !f.grounded, system: id => systems[id],
    journeys, destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000 }),
    log: { info: m => lines.push(m) } };
  const p = createProtection(d, { factionCorporations: [9], ...overrides });
  const miner = add("miner", "miner", employers.forSpecialty(500004, "mining"), "in_space");
  const guard = add("guard", "escort", employers.forSpecialty(500004, "escort"), "docked");
  const calls = () => lines.filter(l => l.includes("help call made") && l.includes("attackerClass=none"));
  const releases = () => lines.filter(l => l.includes("escort released"));
  // The wing reaches the miner's anchor 20 s after it is called.
  const sweep = now => {
    p.tick(now);
    const j = guard.missionJourney;
    if (j && j.status === "outbound" && !j.arrivedAfter) j.arrivedAfter = now + 20_000;
    if (j && j.arrivedAfter && now >= j.arrivedAfter) j.status = "arrived";
  };
  return { p, d, state, miner, guard, lines, calls, releases, sweep, blink };
}

// The wing's legal path blinks away for `gap` ms out of every `cycle` ms (guard-ineligible, a recoverable term).
function run(fx, { from = 1000, ms = 10 * MIN, step = 10_000, cycle = 100_000, gap = 40_000 } = {}) {
  for (let t = from; t <= from + ms; t += step) {
    fx.blink.on = (t - from) >= 30_000 && (t - from) % cycle < gap;
    fx.sweep(t);
  }
}

test("#381 R1: an empire miner on duty for 10 minutes makes exactly 1 preventive call and keeps the same assignment", () => {
  const fx = fixture();
  fx.sweep(1000);
  const first = fx.miner.securityAssignment.ownerID;
  run(fx);
  assert.equal(fx.calls().length, 1, `calls: ${fx.calls().length}\n${fx.lines.join("\n")}`);
  assert.equal(fx.miner.securityAssignment?.ownerID, first, "same assignment kept");
  assert.equal(fx.releases().length, 0);
});

test("#381 mutant: with no grace the wing's blinking path releases and re-calls the same wing (the loop)", () => {
  const fx = fixture({ preventiveGraceMs: 0 });
  fx.sweep(1000);
  run(fx);
  assert.ok(fx.calls().length > 3, `calls: ${fx.calls().length}`);
  assert.ok(fx.releases().length > 3);
});

test("#381 step 1: a release logs its reason and the failing cover() term", () => {
  const fx = fixture();
  fx.sweep(1000);
  fx.blink.on = true;                              // stays gone past the grace window
  for (let t = 11_000; t <= 1000 + 6 * MIN; t += 10_000) fx.sweep(t);
  const lines = fx.releases();
  assert.equal(lines.length, 1, fx.lines.join("\n"));
  assert.match(lines[0], /reason=protection-withdrawn term=guard-ineligible /);
  assert.match(lines[0], /client=miner .*preventive=true/);
  assert.equal(fx.miner.securityAssignment, null);
});

test("#381 control: docking still ends mining cover at once (never graced)", () => {
  const fx = fixture();
  fx.sweep(1000);
  fx.miner.phase = "docked";
  fx.sweep(1001);
  assert.equal(fx.miner.securityAssignment, null);
  assert.match(fx.releases()[0], /term=not-working/);
});

test("#381 control: a grace never delays a hard term (grounded wing releases at once)", () => {
  const fx = fixture();
  fx.sweep(1000);
  fx.guard.grounded = true;
  fx.sweep(11_000);
  assert.equal(fx.miner.securityAssignment, null);
  assert.match(fx.releases()[0], /term=guard-unavailable/);
});

test("#381 control: with a real report the withdrawal is immediate, as before", () => {
  const fx = fixture();
  fx.sweep(1000);
  fx.p.report(fx.miner, { id: "distress:1", source: "distress", systemID: 1, strength: 3 }, 2000);
  fx.blink.on = true;
  fx.sweep(12_000);
  assert.equal(fx.releases().length, 1, fx.lines.join("\n"));
});

// CPL re-rule: a SHORT dock (the miner's own undock is due within the grace window) keeps the preventive escort.
function runDocks(fx, { from = 1000, ms = 10 * MIN, step = 10_000, cycle = 100_000, dock = 40_000 } = {}) {
  for (let t = from; t <= from + ms; t += step) {
    const phaseAt = (t - from) % cycle;
    const docked = (t - from) >= 30_000 && phaseAt < dock;
    fx.miner.phase = docked ? "docked" : "in_space";
    fx.miner.nextTransitionAtMs = docked ? t - phaseAt + dock : t - phaseAt + cycle;   // the undock / the next dock-up
    fx.sweep(t);
  }
}

test("#381 R1b: a 40 s unload dock every 100 s keeps the one preventive call (0 releases)", () => {
  const fx = fixture();
  fx.sweep(1000);
  const first = fx.miner.securityAssignment.ownerID;
  runDocks(fx);
  assert.equal(fx.calls().length, 1, `calls: ${fx.calls().length}\n${fx.lines.join("\n")}`);
  assert.equal(fx.miner.securityAssignment?.ownerID, first);
  assert.equal(fx.releases().length, 0);
});

test("#381 control: a long dock (undock not due within the grace window) releases at once", () => {
  const fx = fixture();
  fx.sweep(1000);
  fx.miner.phase = "docked"; fx.miner.nextTransitionAtMs = 1001 + 30 * MIN;
  fx.sweep(1001);
  assert.equal(fx.miner.securityAssignment, null);
  assert.match(fx.releases()[0], /term=not-working/);
});

test("#381 control: a short dock that is not followed by an undock releases when the window ends", () => {
  const fx = fixture();
  fx.sweep(1000);
  fx.miner.phase = "docked"; fx.miner.nextTransitionAtMs = 1001 + MIN;
  for (let t = 1001; t <= 1001 + 6 * MIN; t += 10_000) fx.sweep(t);
  assert.equal(fx.releases().length, 1, fx.lines.join("\n"));
  assert.equal(fx.miner.securityAssignment, null);
});

test("b28 S4 / SS-13: escort demand counters show open preventive orders, free wings and no-wing misses", () => {
  const fx = fixture();
  fx.guard.grounded = true;                 // the only escort wing cannot be called
  fx.sweep(1000);
  let demand = fx.p.escortDemand();
  assert.equal(demand.preventiveOpen, 0);
  assert.equal(demand.noWingMisses, 1, JSON.stringify(demand));
  assert.equal(demand.noWingMissesPreventive, 1);
  assert.equal(demand.demandRows, 1);
  assert.equal(demand.freeEscortWings, 1, "custody only: the grounded wing holds no job");
  fx.guard.grounded = false;
  fx.sweep(11_000);
  fx.sweep(21_000);
  demand = fx.p.escortDemand();
  assert.equal(demand.preventiveOpen, 1, JSON.stringify(demand));
  assert.equal(demand.callsMade, 1);
  assert.equal(demand.noWingMisses, 1, "misses count since start");
  assert.equal(demand.freeEscortWings, 1, "sampled once a minute");
  fx.sweep(1000 + 60_000);
  assert.equal(fx.p.escortDemand().freeEscortWings, 0, "the wing is on the miner's order");
  const copy = fx.p.escortDemand();
  copy.noWingMisses = 99;
  assert.equal(fx.p.escortDemand().noWingMisses, 1, "a copy, not the live counters");
});
