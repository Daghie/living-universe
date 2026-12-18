"use strict";
require("../helpers/testEnv")();
const assert = require("node:assert/strict");
const database = require("../../src/gameStore");
const repo = require("../../src/gameStore/tableRepository").createTableRepository("in-space", { strict: true });
const storage = require("../../src/_secondary/capsuleerRecovery/state").createRecoveryStorage(repo);
const native = require("../../src/space/npc/nativeNpcStore");
const { createLivingSafeReturns } = require("../../src/space/npc/ambientTraffic/livingSafeReturns");
const { createCorporationStockLedger } = require("../../src/space/npc/ambientTraffic/livingCorporationStock");
const employer = require("../../src/services/corporation/empireEmployers").EMPLOYERS[0];
const [backend, stage] = process.argv.slice(2);
assert.ok(["faction", "legacy"].includes(backend));
const corporationID = backend === "faction" ? employer.corporationID : 42;
const actorID = `interleaving-${backend}`, entityID = backend === "faction" ? 980071000001 : 980072000001;
const populationPath = `/safeReturnInterleaving-${backend}/population`;
const fit = { corporationID, stationID: 10, token: `overlap-fit-${backend}`, actorID, shipTypeID: 50,
  items: [{ typeID: 50, quantity: 1 }, { typeID: 51, quantity: 1 }] };
const ledger = createCorporationStockLedger({ repo, authorizeFactionBase: () => true, factionMigrationStation: () => 10 });
repo.ensureTable("npcRuntimeState");
let state = structuredClone(repo.read("npcRuntimeState", populationPath).data);
function save() {
  assert.equal(repo.write("npcRuntimeState", populationPath, structuredClone(state)).success, true);
  return repo.flushTableSync("npcRuntimeState").success;
}
function projection(uuid, quantity) {
  assert.equal(native.upsertNativeEntity({ entityID, itemID: entityID, typeID: 50, systemID: 30000142,
    livingUniverseActorID: actorID, capsuleerIssueToken: fit.token, capsuleerStockGeneration: 2,
    capsuleerProjectionID: uuid, conditionState: { armorDamage: 0.3 }, transient: false }).success, true);
  assert.equal(native.upsertNativeController({ entityID, systemID: 30000142,
    operatorKind: "livingUniverse", transient: false }).success, true);
  assert.equal(native.upsertNativeCargo({ cargoID: entityID + 100, entityID, typeID: 1230, quantity,
    flagID: 5, moduleID: 0, transient: false }).success, true);
  assert.equal(database.flushAllSync().success, true);
}
if (stage === "prepare") {
  state = { createdAtMs: 600, actors: { [actorID]: { actorID, flightID: "f", corporationID,
    shipTypeID: 50, stockReservationID: fit.token, stockGeneration: 2, stockDrawn: true,
    capsuleerProjectionID: "overlap-a", liveEntityID: entityID, state: "materialized",
    currentSystemID: 30000142, pilot: { characterID: 444 }, losses: 0 } },
    flights: { f: { flightID: "f", actorIDs: [actorID], entityIDs: [entityID], materialized: true,
      phase: "duty_live", currentSystemID: 30000142 } } };
  save();
  ledger.deployments.credit({ ...fit, token: `overlap-seed-${backend}` });
  ledger.deployments.reserve(fit); ledger.deployments.issue(fit);
  projection("overlap-a", 125);
}
const returns = createLivingSafeReturns({ storage, native, state: () => state, ledger: () => ledger,
  home: () => ({ stationID: 30, systemID: 30000140 }), economy: () => ({}), pending: () => false,
  entity: () => null, releaseBudget() {}, markActor() {}, markFlight() {},
  checkpoint() { if (stage === "prepare") throw Error("INJECTED_AFTER_RETURN_CREDIT"); return save(); },
  removeProjection: () => true });
const entity = uuid => ({ itemID: entityID, livingUniverseActorID: actorID,
  capsuleerIssueToken: fit.token, capsuleerStockGeneration: 2, capsuleerProjectionID: uuid });
const available = () => Number(ledger.deployments.get(corporationID).bases[30]?.[1230] || 0);
if (stage === "prepare") {
  const a = returns.prepare(entity("overlap-a"), { nowMs: 100 });
  assert.equal(a.success, false); assert.match(a.errorMsg, /INJECTED_AFTER_RETURN_CREDIT/);
  assert.equal(returns.blocked(state.actors[actorID]), true);
  assert.equal(available(), 125);
  const frozen = returns.lookup(entity("overlap-a")); assert.equal(frozen.phase, "prepared");
  // Reconstruct the precise pre-fix overlap for upgrade/replay coverage. The
  // fixed departure gate forbids creating B while A is pending in normal play.
  const b = { ...frozen, id: frozen.id.replace(/overlap-a$/, "overlap-b"), projectionID: "overlap-b", atMs: 200,
    cargo: [{ typeID: 1230, quantity: 50 }], otherCargo: [{ typeID: 1230, quantity: 50 }] };
  assert.equal(ledger.deployments.safeReturnIssuedFit({ ...b, operationID: b.id, nowMs: b.atMs }).success, true);
  storage.put("returns", b.id, { ...b, phase: "complete" });
  Object.assign(state.actors[actorID], { liveEntityID: entityID, state: "materialized", capsuleerProjectionID: "overlap-c",
    miningHold: { ore: [{ typeID: 1230, quantity: 25 }], volumeM3: 2.5 } });
  delete state.actors[actorID].capsuleerDetached;
  // A cold native allocator can reuse the same numeric ID. UUID C owns its
  // backing hull/cargo; the frozen return A must leave both intact.
  projection("overlap-c", 25);
  assert.equal(repo.write("npcRuntimeState", populationPath, structuredClone(state)).success, true);
  assert.equal(repo.flushTableSync("npcRuntimeState").success, true);
  assert.equal(available(), 175);
  assert.equal([...storage.entries("returns")].filter(([, r]) => r.worldCreatedAtMs === 600 && r.actorID === actorID && r.phase === "prepared").length, 1);
} else if (stage === "cold-live") {
  const pilot = structuredClone(state.actors[actorID]), flight = structuredClone(state.flights.f);
  const hull = native.getNativeEntity(entityID), cargo = native.listNativeCargoForEntity(entityID);
  assert.equal(returns.blocked(state.actors[actorID]), true);
  returns.resume(); returns.resume();
  assert.equal(available(), 175);
  assert.deepEqual(state.actors[actorID], pilot); assert.deepEqual(state.flights.f, flight);
  assert.deepEqual(native.getNativeEntity(entityID), hull);
  assert.deepEqual(native.listNativeCargoForEntity(entityID), cargo);
  assert.ok(native.getNativeController(entityID));
  assert.equal(returns.blocked(state.actors[actorID]), false);
  assert.equal(ledger.deployments.getIssue(corporationID, fit.token).safeReturn.projectionID, "overlap-b");
} else if (stage === "cold-complete") {
  assert.equal(returns.prepare(entity("overlap-c"), { nowMs: 300 }).success, true);
  assert.equal(available(), 200); assert.equal(native.getNativeEntity(entityID), null);
  assert.equal(state.actors[actorID].state, "docked");
} else if (stage === "replay") {
  returns.resume();
  for (const [, row] of storage.entries("returns")) {
    if (row.actorID !== actorID) continue;
    assert.equal(row.phase, "complete");
    assert.equal(returns.prepare(entity(row.projectionID)).success, true);
  }
  assert.equal(available(), 200); assert.equal(native.getNativeEntity(entityID), null);
} else throw Error("Unknown interleaving stage");
assert.equal(ledger.deployments.getIssue(corporationID, fit.token).status, "issued");
assert.equal(state.actors[actorID].losses, 0);
assert.equal(database.flushAllSync().success, true);
console.log("RESULT=" + JSON.stringify({ backend, stage, cargoUnitsAtHome: available(), issuedFits: 1, losses: 0 }));
database.shutdown("safe-return-interleaving-cold-stage");
