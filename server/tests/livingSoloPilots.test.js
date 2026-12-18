"use strict";

// Solo hauler and miner flights: the split arithmetic, the hull odds, and a
// planned population with the share on. Pure cases run in the fast lane; the
// plan cases need the static universe and skip without it.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const solo = require(path.join(repoRoot, "server/src/_secondary/soloPilots"));
const { countRolePacks } = require(path.join(repoRoot, "server/src/_secondary/factionHaulerMix"));

test("splitPacks at 0% is the greedy split the planner always used", () => {
  for (const [wing, sizes] of [[3, [1, 3]], [4, [1, 4]]]) {
    for (let count = 0; count <= 120; count += 1) {
      const { wings, solos } = solo.splitPacks(count, wing, 0);
      assert.equal(wings * wing + solos, count);
      assert.equal(wings + solos, countRolePacks(count, sizes), `${wing}-wing, ${count} pilots`);
    }
  }
});

test("splitPacks at 15% leaves whole wings and about 15% solos", () => {
  for (const [wing, count] of [[3, 86], [3, 108], [4, 94], [4, 142]]) {
    const { wings, solos } = solo.splitPacks(count, wing, 15);
    assert.equal(wings * wing + solos, count);
    assert.ok(Number.isInteger(wings) && wings >= 0);
    assert.ok(solos >= Math.round(count * 0.15) && solos < Math.round(count * 0.15) + wing, `${count}: ${solos} solos`);
  }
  assert.deepEqual(solo.splitPacks(2, 3, 15), { wings: 0, solos: 2 });
  assert.deepEqual(solo.splitPacks(0, 4, 15), { wings: 0, solos: 0 });
});

test("packSizeAt places every solo and spreads them through the order", () => {
  const wings = 24, solos = 16, wing = 3;
  const sizes = Array.from({ length: wings + solos }, (_u, i) => solo.packSizeAt(i, wings, solos, wing));
  assert.equal(sizes.filter(size => size === 1).length, solos);
  assert.equal(sizes.filter(size => size === wing).length, wings);
  const firstHalf = sizes.slice(0, 20).filter(size => size === 1).length;
  assert.ok(firstHalf >= 6 && firstHalf <= 10, `solos in the first half: ${firstHalf}`);
  assert.equal(solo.packSizeAt(0, 5, 0, 4), 4);
  assert.equal(solo.packSizeAt(0, 0, 5, 4), 1);
});

test("solo miner tiers are overwhelmingly entry, never experienced", () => {
  const counts = { entry: 0, competent: 0, specialist: 0, experienced: 0 };
  for (let i = 0; i < 10_000; i += 1) counts[solo.soloMinerTier(`seed:${i}`)] += 1;
  assert.equal(counts.experienced, 0);
  assert.ok(counts.entry > 9_200 && counts.entry < 9_600, `entry ${counts.entry}`);
  assert.ok(counts.competent > 250 && counts.competent < 550, `competent ${counts.competent}`);
  assert.ok(counts.specialist > 100 && counts.specialist < 300, `specialist ${counts.specialist}`);
});

test("solo hauler bands are mostly T1 with a rare transport and rarer freighter", () => {
  const counts = {};
  for (let i = 0; i < 20_000; i += 1) {
    const band = solo.soloHaulerBand(`seed:${i}`);
    counts[band] = (counts[band] || 0) + 1;
  }
  const t1 = counts.haulerCivilian + counts.haulerStandard + counts.haulerBulk;
  assert.ok(t1 / 20_000 > 0.92 && t1 / 20_000 < 0.94, `T1 share ${t1 / 20_000}`);
  assert.ok(counts.haulerSecure / 20_000 > 0.04 && counts.haulerSecure / 20_000 < 0.08);
  assert.ok(counts.haulerTrunk > 80 && counts.haulerTrunk < 330, `freighters ${counts.haulerTrunk}`);
});

test("landing distance: T1 haulers land 10 km off 75%, other transports 5%", () => {
  const share = group => {
    let off = 0;
    for (let i = 0; i < 20_000; i += 1) if (solo.soloHaulerLandingMeters(group, `f:${i}`) === 10_000) off += 1;
    return off / 20_000;
  };
  for (const group of ["haulerCivilian", "haulerStandard", "haulerBulk"]) {
    assert.ok(Math.abs(share(group) - 0.75) < 0.02, `${group} ${share(group)}`);
  }
  for (const group of ["haulerSecure", "haulerTrunk"]) {
    assert.ok(Math.abs(share(group) - 0.05) < 0.01, `${group} ${share(group)}`);
  }
  for (let i = 0; i < 200; i += 1) {
    assert.ok([0, 10_000].includes(solo.soloHaulerLandingMeters("haulerSecure", `x:${i}`)));
  }
});

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

let planApi = null;
function plan() {
  if (!planApi) {
    planApi = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingUniverseRuntime"))
      .createLivingUniverseRuntime({
        livingEconomyRuntime: {
          shouldHoldReplacementFlight: () => false,
          getAllocationRetirementBlockers: () => [],
        },
      }).plan;
  }
  return planApi;
}

const T1 = 1_700_000_000_000;
const EMPIRES = [500001, 500002, 500003, 500004];

function count(state, role, factionID) {
  const flights = Object.values(state.flights).filter(flight => flight.actorIDs.some(id =>
    state.actors[id].role === role && (!factionID || Number(state.actors[id].factionID) === factionID)));
  return { flights, solos: flights.filter(flight => flight.actorIDs.length === 1) };
}

test("a planned world with a solo share has the same pilots and more solo haulers and miners", { skip }, () => {
  const base = plan().buildPopulationPlan(5000, T1, { loreFleetRevision: 1, scoutRevision: 1 });
  const soloed = plan().buildPopulationPlan(5000, T1, { loreFleetRevision: 1, scoutRevision: 1, soloPilotPercent: 15 });
  assert.equal(base.soloPilotPercent, undefined);
  assert.equal(soloed.soloPilotPercent, 15);
  assert.equal(Object.keys(soloed.actors).length, Object.keys(base.actors).length);
  for (const factionID of EMPIRES) {
    for (const role of ["hauler", "miner"]) {
      const a = count(base, role, factionID), b = count(soloed, role, factionID);
      assert.ok(b.solos.length > a.solos.length, `${role} ${factionID}: ${a.solos.length} -> ${b.solos.length}`);
    }
  }
  // No solo miner flight carries a support ship, an Orca/Porpoise or a capital.
  for (const flight of Object.values(soloed.flights)) {
    if (flight.actorIDs.length !== 1) continue;
    const actor = soloed.actors[flight.actorIDs[0]];
    assert.notEqual(actor.role, "mining_support");
    if (actor.role === "miner") assert.ok(!/Porpoise|Orca|Rorqual|Industrial Command|Capital/i.test(String(actor.doctrineID)), actor.doctrineID);
  }
});

test("without the setting the plan is unchanged", { skip }, () => {
  const a = plan().buildPopulationPlan(5000, T1, { loreFleetRevision: 1, scoutRevision: 1 });
  const b = plan().buildPopulationPlan(5000, T1, { loreFleetRevision: 1, scoutRevision: 1, soloPilotPercent: 0 });
  assert.deepEqual(Object.keys(b.flights), Object.keys(a.flights));
  assert.equal(b.soloPilotPercent, undefined);
});

// ---- behaviour: noob miners -------------------------------------------------------------------------------

const { createWorkerWarnings } = require(path.join(repoRoot, "server/src/_secondary/livingWorkerWarnings"));
const { createFlightEscape } = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingFlightEscape"));

test("a noob miner crew is entry-tier miners only", () => {
  const miner = tier => ({ role: "miner", skillTier: tier });
  assert.equal(solo.isNoobMinerCrew([miner("entry")]), true);
  assert.equal(solo.isNoobMinerCrew([miner("entry"), miner("entry"), miner("entry"), miner("entry")]), true);
  assert.equal(solo.isNoobMinerCrew([miner("competent")]), false);
  assert.equal(solo.isNoobMinerCrew([miner("entry"), { role: "mining_support", skillTier: "entry" }]), false);
  assert.equal(solo.isNoobMinerCrew([]), false);
});

function warningsRig(noob) {
  const events = new Map(), escapes = [], prepares = [];
  const flight = { flightID: "f1", family: "miner", currentSystemID: 30002659, homeFactionID: 500001,
    materialized: true, phase: "duty_live", leadEntityID: 5001 };
  const w = createWorkerWarnings({
    on: (name, fn) => { events.set(name, fn); return () => {}; },
    flightByID: id => (id === "f1" ? flight : null),
    listFlights: () => [flight],
    leadHull: () => ({ itemID: 5001, position: { x: 0, y: 0, z: 0 } }),
    isLawful: () => false, factionOf: f => f.homeFactionID, isMember: () => false, onGrid: () => true,
    isNoobFlight: () => noob,
    escape: (f, request) => { escapes.push(request.cause); return true; },
    prepare: (f, request) => { prepares.push(request.cause); return true; },
    simNow: () => 1_800_000_000_000, wallNow: () => 1_800_000_000_000,
  });
  w.attach();
  const hull = { itemID: 5001, livingUniverseFlightID: "f1", npcRole: "miner" };
  const ship = { itemID: 9001, session: { characterID: 42 }, position: { x: 1, y: 1, z: 1 } };
  return { w, events, escapes, prepares, hull, ship };
}

test("a noob miner ignores a lock and a landing; an ordinary miner reacts to both", () => {
  const noob = warningsRig(true);
  noob.events.get("npcTargeted")(noob.hull, noob.ship, 1_800_000_000_000);
  noob.events.get("playerLandedOnGrid")(noob.ship, 30002659, 1_800_000_000_000);
  assert.deepEqual(noob.escapes, []);
  assert.deepEqual(noob.prepares, []);
  assert.equal(noob.w.counters.noob >= 2, true);

  const ordinary = warningsRig(false);
  ordinary.events.get("npcTargeted")(ordinary.hull, ordinary.ship, 1_800_000_000_000);
  assert.deepEqual(ordinary.escapes, ["lock"]);
});

function escapeRig({ noob, damaged }) {
  const PHASE = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingUniverseRuntime")).PHASE;
  const ship = { itemID: 7001, position: { x: 0, y: 0, z: 0 }, activeModuleEffects: new Map() };
  const scene = { getEntityByID: id => (id === 9001 ? { itemID: 9001 } : null), staticEntities: [] };
  const runtime = { scenes: new Map([[1, scene]]) };
  const calls = [];
  const escape = createFlightEscape({ PHASE, log: { info() {} }, gateID: () => 50002840,
    live: () => [ship], landed: () => true, mark() {},
    controller: () => ({ lastAggressedAtMs: 999_000, lastAggressorID: 9001 }), scrambled: () => false,
    homeStationID: () => 60001, dockRank: () => 2, reports: () => [], unit: () => 0,
    warp: () => true, jump: (...args) => calls.push(["jump", args[4]]), dock: () => calls.push(["dock"]),
    shelter: () => calls.push(["shelter"]), resume() {},
    isNoobFlight: () => noob, tookDamage: () => damaged });
  const flight = { flightID: "miner1", family: "miner", currentSystemID: 1, currentNodeIndex: 0, direction: 1, phase: "gate_dwell" };
  const route = { kind: "network", systemIDs: [1, 2], edges: [{ sourceGateID: 50002840 }] };
  return { escape, runtime, route, flight, scene, calls };
}

test("a noob miner that was aggressed but took no damage does not flee; once damaged it does", () => {
  const missed = escapeRig({ noob: true, damaged: false });
  assert.equal(missed.escape.physical(missed.runtime, missed.route, missed.flight, missed.scene, 1_000_000), null);
  assert.deepEqual(missed.calls, []);

  const hit = escapeRig({ noob: true, damaged: true });
  hit.escape.physical(hit.runtime, hit.route, hit.flight, hit.scene, 1_000_000);
  assert.deepEqual(hit.calls, [["jump", "fleeing-gate-jump"]]);

  const ordinary = escapeRig({ noob: false, damaged: false });
  ordinary.escape.physical(ordinary.runtime, ordinary.route, ordinary.flight, ordinary.scene, 1_000_000);
  assert.deepEqual(ordinary.calls, [["jump", "fleeing-gate-jump"]], "an ordinary miner flees from aggression alone");
});
