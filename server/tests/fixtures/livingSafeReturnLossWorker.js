"use strict";
require("../helpers/testEnv")();
const assert = require("node:assert/strict");
const database = require("../../src/gameStore");
const repo = require("../../src/gameStore/tableRepository").createTableRepository("in-space", { strict: true });
const storage = require("../../src/_secondary/capsuleerRecovery/state").createRecoveryStorage(repo);
const { outcomeKey } = require("../../src/_secondary/capsuleerRecovery/outcomes");
const { createLivingSafeReturns } = require("../../src/space/npc/ambientTraffic/livingSafeReturns");
const { createCorporationStockLedger } = require("../../src/space/npc/ambientTraffic/livingCorporationStock");
const employer = require("../../src/services/corporation/empireEmployers").EMPLOYERS[0];
const [backend, scenario, stage] = process.argv.slice(2);
assert.ok(["faction", "legacy"].includes(backend)); assert.ok(["credited", "uncredited"].includes(scenario));
const credited = scenario === "credited", suffix = `${backend}-${scenario}`;
const corporationID = backend === "faction" ? employer.corporationID : 42;
const actorID = `lost-return-${suffix}`, stationID = 40 + (backend === "faction" ? 0 : 2) + (credited ? 0 : 1);
const fit = { corporationID, token: `lost-fit-${suffix}`, actorID, shipTypeID: 50,
  stationID: 10, items: [{ typeID: 50, quantity: 1 }, { typeID: 51, quantity: 1 }] };
const a = { id: `return-a-${suffix}`, phase: "prepared", worldCreatedAtMs: stationID,
  actorID, corporationID, issueToken: fit.token, shipTypeID: fit.shipTypeID,
  entityID: 980090000000 + stationID, projectionID: "projection-a", generation: 2, flightID: "f",
  stationID, systemID: 30000140, atMs: 100,
  cargo: [{ typeID: 1230, quantity: 125 }], otherCargo: [{ typeID: 1230, quantity: 125 }] };
const b = { ...a, id: `return-b-${suffix}`, projectionID: "projection-b", atMs: 200,
  cargo: [{ typeID: 1230, quantity: 50 }], otherCargo: [{ typeID: 1230, quantity: 50 }] };
const pilot = { ownerKind: "livingUniverse", worldCreatedAtMs: a.worldCreatedAtMs, pilotID: actorID,
  corporationID, issueToken: fit.token, generation: a.generation };
const lossID = outcomeKey(a.entityID, pilot), populationPath = `/lostReturn-${suffix}`;
repo.ensureTable("npcRuntimeState");
const ledger = createCorporationStockLedger({ repo, authorizeFactionBase: () => true, factionMigrationStation: () => 10 });
let state;
function save() {
  assert.equal(repo.write("npcRuntimeState", populationPath, structuredClone(state)).success, true);
  assert.equal(repo.flushTableSync("npcRuntimeState").success, true);
  return true;
}
if (stage === "prepare") {
  assert.equal(ledger.deployments.credit({ ...fit, token: `seed-${suffix}` }).success, true);
  assert.equal(ledger.deployments.reserve(fit).success, true);
  assert.equal(ledger.deployments.issue(fit).success, true);
  storage.put("returns", a.id, a);
  if (credited) {
    for (const row of [a, b]) assert.equal(ledger.deployments.safeReturnIssuedFit({ ...row, operationID: row.id }).success, true);
    storage.put("returns", b.id, { ...b, phase: "complete" });
  }
  assert.equal(ledger.deployments.lose({ ...fit, operationID: lossID }).success, true);
  // Exact destruction/loss authority survives even when its payload has already
  // compacted. The uncredited return cannot reclaim any wreck inventory.
  storage.put("outcomes", lossID, { id: lossID, phase: "complete", pilot,
    sourceEntityID: a.entityID, removalConfirmed: true, compactedAtMs: 300 });
  state = { createdAtMs: a.worldCreatedAtMs, actors: { [actorID]: {
    actorID, corporationID, flightID: "f", shipTypeID: 50, stockReservationID: null,
    stockGeneration: 3, stockDrawn: false, state: "virtual", liveEntityID: 0,
    losses: 1, pilot: { characterID: 444 }, capsuleerLastLossID: lossID,
  } }, flights: {} };
  save();
} else state = structuredClone(repo.read("npcRuntimeState", populationPath).data);
const originalPilot = structuredClone(state.actors[actorID]), originalIssue = ledger.deployments.getIssue(corporationID, fit.token);
const originalRows = structuredClone(repo.read("livingCorporationStock", "/").data);
const returns = createLivingSafeReturns({ storage, state: () => state, ledger: () => ledger,
  native: { getNativeEntity: () => null, flushNativeRemoval: () => ({ success: true }) },
  pending: () => false, economy: () => ({}), entity: () => null,
  markActor() { assert.fail("obsolete return changed the pilot"); }, markFlight() {}, releaseBudget() {},
  checkpoint: save, removeProjection: () => true });
if (stage === "prepare") {
  assert.equal(returns.blocked(state.actors[actorID]), true);
} else if (stage === "cold-retry") {
  const entries = storage.entries;
  storage.entries = function*(group) { if (group === "returns") throw Error("COLD_INDEX_READ_REFUSED"); yield* entries.call(this, group); };
  assert.throws(() => returns.tick(1000), /COLD_INDEX_READ_REFUSED/);
  storage.entries = entries;
  assert.deepEqual(returns.tick(2000, { limit: 1, budgetMs: 100 }), { visited: 1, completed: 1, pending: 0 });
} else if (stage === "replay") {
  assert.deepEqual(returns.tick(3000), { visited: 0, completed: 0, pending: 0 });
} else throw Error("Unknown cold loss stage");
assert.deepEqual(state.actors[actorID], originalPilot);
assert.deepEqual(ledger.deployments.getIssue(corporationID, fit.token), originalIssue);
assert.deepEqual(repo.read("livingCorporationStock", "/").data, originalRows, "return completion changes no lost-fit or stock rows");
assert.equal(originalIssue.status, "lost");
assert.equal(originalIssue.lossSettlement.operationID, lossID);
assert.equal(Object.keys(originalIssue.safeReturnCredits || {}).length, credited ? 2 : 0);
const cargo = Number(ledger.deployments.get(corporationID).bases[stationID]?.[1230] || 0);
assert.equal(cargo, credited ? 175 : 0);
if (stage !== "prepare") {
  assert.equal(returns.blocked(state.actors[actorID]), false);
  const saved = storage.get("returns", a.id); assert.equal(saved.phase, "complete");
  if (!credited) { assert.equal(saved.resolution, "combat-loss"); assert.equal(saved.lossID, lossID); }
  assert.throws(() => ledger.deployments.safeReturnIssuedFit({ ...a, operationID: `new-credit-${suffix}` }), /SAFE_RETURN_ISSUED_FIT_REQUIRED/);
  save();
}
assert.equal(database.flushAllSync().success, true);
console.log("COLD_LOST_RETURN=" + JSON.stringify({ backend, scenario, stage, cargo,
  phase: storage.get("returns", a.id).phase, generation: state.actors[actorID].stockGeneration, losses: 1 }));
database.shutdown("safe-return-lost-cold-stage");
