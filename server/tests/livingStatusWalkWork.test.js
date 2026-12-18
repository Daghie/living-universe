"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const world = require("./helpers/livingWorld");
const roleWorkContracts = require("../src/space/npc/ambientTraffic/livingRoleWorkContracts");
const { createLivingUniverseRuntime } = require(path.join(
  __dirname, "..", "src", "space", "npc", "ambientTraffic", "livingUniverseRuntime"));

const FLIGHTS = 12;
const CREW = 8;

// Synthetic metadata: the walk's work is under test, not an authored fit.
function fixture() {
  const reads = { profile: 0, loadout: 0, evidence: 0 };
  const npcData = {
    getNpcProfile: id => (reads.profile++, id === "test_miner"
      ? { profileID: id, shipTypeID: 10, loadoutID: "one" } : null),
    getNpcLoadout: id => (reads.loadout++, id === "one"
      ? { modules: [], governance: { doctrineID: "synthetic", role: "miner" } } : null),
  };
  const economy = {
    getStatus: () => ({ enabled: true }),
    shouldHoldReplacementFlight: () => false,
    auditReplacementCoverage: () => ({}),
    auditReplacementActor: () => null,
    foldReplacementCoverage: () => ({}),
    getRoleWorkEvidence: (livingState, options) => (reads.evidence++, roleWorkContracts.buildEvidenceIndex({
      livingState, economyState: {}, authorizeActorBase: () => true,
      operatingBlocker: options.operatingBlocker,
    })),
  };
  const runtime = createLivingUniverseRuntime({
    config: { livingUniverseEnabled: true, livingUniverseCorporationStockEnabled: true },
    npcData, livingEconomyRuntime: economy,
  });
  const actors = [], flights = [];
  for (let f = 0; f < FLIGHTS; f++) {
    const crew = [];
    for (let a = 0; a < CREW; a++) {
      // Drawn stock with no matching issue: the departure check runs to the fit.
      crew.push(world.actor(`pilot-${f}-${a}`, { shipTypeID: 10, flightID: `flight-${f}`,
        factionID: 500001, corporationID: 1000001, stockDrawn: true,
        stockReservationID: `issue-${f}-${a}` }));
    }
    actors.push(...crew);
    flights.push(world.flight(`flight-${f}`, crew));
  }
  world.installUniverse({ runtime, actors, flights });
  return { reads, runtime };
}

test("one status walk checks each flight's departure once, not once per pilot", () => {
  const { reads, runtime } = fixture();
  const status = runtime.getStatus(1_000);
  assert.equal(reads.evidence, 1);
  assert.equal(status.populationCensus.actual.actorRows, FLIGHTS * CREW);
  // No hull was issued, so each departure check stops at its first pilot: one
  // fit read per question. Asked per pilot that is FLIGHTS * CREW reads.
  assert.equal(reads.profile, FLIGHTS, "each flight's departure is checked once per walk");
  const blockers = new Set(status.populationCensus.roleCells
    .flatMap(cell => Object.keys(cell.workBlockers)));
  assert.ok(blockers.has("NO_ISSUED_OPERATIONAL_HULL"), "the stub flights have no issued hulls");

  // b22 A1b: a later walk reuses each pilot's answer (livingStatusMemo) instead of
  // asking again; a verify walk bypasses the reuse and asks every flight afresh.
  reads.profile = 0;
  runtime.getStatus(2_000);
  assert.equal(reads.profile, 0, "a later walk reuses the last answer for untouched pilots");
  // b22 A1b reopen (Perf ruling): verify compares against the evidence index the served
  // status used, so it no longer rebuilds it (a rebuilt index would count economy
  // changes since as drift); it still bypasses the per-pilot reuse.
  reads.profile = reads.evidence = 0;
  const verified = runtime.getStatus(3_000, { verify: true });
  assert.equal(reads.evidence, 0, "a verify walk reuses the served evidence index");
  assert.ok(verified.populationCensus.work.statusMemo.recomputed >= FLIGHTS * CREW,
    "a verify walk asks every pilot again");
});

test("a status without role-work evidence builds none and still counts people", () => {
  const { reads, runtime } = fixture();
  const full = runtime.getStatus(1_000);
  reads.profile = reads.evidence = 0;
  const light = runtime.getStatus(1_000, { roleWork: false });
  assert.equal(reads.evidence, 0);
  assert.equal(reads.profile, 0);
  assert.equal(light.actorCount, full.actorCount);
  assert.equal(light.flightCount, full.flightCount);
  assert.deepEqual(light.roles, full.roles);
  assert.deepEqual(light.conflict, full.conflict);
});

test("module host status asks the runtime for no role-work evidence", (t) => {
  const universe = require(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingUniverseRuntime"));
  const runtime = universe.getDefaultLivingUniverseRuntime();
  const original = runtime.getStatus;
  const asked = [];
  runtime.getStatus = (nowMs, options) => (asked.push(options?.roleWork), { economy: { enabled: true } });
  t.after(() => { runtime.getStatus = original; });
  const modules = path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingModules");
  require(path.join(modules, "livingUniverse.js")).status({ nowMs: 1 });
  assert.deepEqual(require(path.join(modules, "livingEconomy.js")).status({ nowMs: 1 }), { enabled: true });
  assert.deepEqual(asked, [false, false]);
});
