"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createLivingSafeReturns } = require("../src/space/npc/ambientTraffic/livingSafeReturns");
const employer = require("../src/services/corporation/empireEmployers").EMPLOYERS[0];

for (const backend of ["faction", "legacy"]) {
  test(backend + " completes an already-credited old return after the newer sortie's fit is lost", () => {
    const rows = new Map();
    const ports = { read: (key, fallback) => rows.get(key) || fallback,
      write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
      remove: key => { rows.delete(key); return true; }, flush() {}, authorize: () => true };
    let stock = backend === "faction" ? createFactionResources(ports) : createDeploymentStock(ports);
    const corporationID = backend === "faction" ? employer.corporationID : 42;
    const fit = { corporationID, token: "issued-original-fit", actorID: "pilot-a", shipTypeID: 50,
      stationID: 10, items: [{ typeID: 50, quantity: 1 }, { typeID: 51, quantity: 1 }] };
    assert.equal(stock.credit({ ...fit, token: "seed" }).success, true);
    assert.equal(stock.reserve(fit).success, true);
    assert.equal(stock.issue(fit).success, true);
    const a = { id: "old-prepared-return-a", phase: "prepared", worldCreatedAtMs: 9100,
      actorID: fit.actorID, corporationID, issueToken: fit.token, shipTypeID: 50,
      entityID: 980090000001, projectionID: "projection-a", generation: 2, flightID: "f",
      stationID: 20, systemID: 30000140, atMs: 100,
      cargo: [{ typeID: 1230, quantity: 125 }], otherCargo: [{ typeID: 1230, quantity: 125 }] };
    const b = { ...a, id: "later-completed-return-b", projectionID: "projection-b", atMs: 200,
      cargo: [{ typeID: 1230, quantity: 50 }], otherCargo: [{ typeID: 1230, quantity: 50 }] };
    assert.equal(stock.safeReturnIssuedFit({ ...a, operationID: a.id, nowMs: a.atMs }).success, true);
    assert.equal(stock.safeReturnIssuedFit({ ...b, operationID: b.id, nowMs: b.atMs }).success, true);
    // This is the supported pre-fix A/B overlap. C has now died, and the pilot
    // has advanced generation. Only A's receipt and tombstone need finishing.
    assert.equal(stock.lose({ ...fit, operationID: "projection-c-loss" }).success, true);
    stock = backend === "faction" ? createFactionResources(ports) : createDeploymentStock(ports);
    const getIssue = (corp, token) => backend === "faction" ? stock.getOperation(corp, token) : stock.getIssue(corp, token);
    const cargo = () => backend === "faction" ? stock.available(employer.factionID, 1230, 20) : stock.get(corporationID).bases[20][1230];
    assert.equal(cargo(), 175);
    const actor = { actorID: fit.actorID, corporationID, stockReservationID: null, stockGeneration: 3,
      state: "virtual", liveEntityID: 0, losses: 1, pilot: { characterID: 444 } };
    const state = { createdAtMs: 9100, actors: { [actor.actorID]: actor }, flights: {} };
    const savedActor = structuredClone(actor), intents = new Map([[a.id, structuredClone(a)], [b.id, { ...b, phase: "complete" }]]);
    const storage = { get: (_group, id) => structuredClone(intents.get(id)),
      put: (_group, id, row) => intents.set(id, structuredClone(row)),
      *entries() { yield* intents; } };
    const errors = [];
    const ledger = { deployments: { getIssue, safeReturnIssuedFit(row) {
      try { return stock.safeReturnIssuedFit(row); } catch (error) { errors.push(error.message); throw error; }
    } } };
    const returns = createLivingSafeReturns({ storage, state: () => state, ledger: () => ledger,
      native: { getNativeEntity: () => null, flushNativeRemoval: () => ({ success: true }) },
      pending: () => false, economy: () => ({}), entity: () => null,
      markActor() {}, markFlight() {}, releaseBudget() {}, checkpoint: () => true,
      removeProjection: () => true });
    const visits = [];
    for (let i = 0; i < 8; i++) visits.push(returns.tick(1000 + i * 1000, { limit: 1, budgetMs: 100 }));
    const result = { backend, issueStatus: getIssue(corporationID, fit.token).status,
      permanentCreditProofs: Object.keys(getIssue(corporationID, fit.token).safeReturnCredits).length,
      cargo: cargo(), visits, errors, blocked: returns.blocked(actor), phase: intents.get(a.id).phase };
    console.log("REVIEW_CREDITED_LOST_FIT=" + JSON.stringify(result));
    assert.equal(cargo(), 175, "replay must retain exactly the already-credited cargo");
    assert.deepEqual(actor, savedActor, "replay must preserve the newer loss and pilot generation");
    const originalIssue = structuredClone(getIssue(corporationID, fit.token));
    for (const change of [
      { cargo: [{ typeID: 1230, quantity: 126 }] }, { otherCargo: [] },
      { generation: 3 }, { projectionID: "wrong" }, { stationID: 21 },
    ]) assert.throws(() => stock.safeReturnIssuedFit({ ...a, ...change, operationID: a.id }), /SAFE_RETURN_RECEIPT_COLLISION/);
    for (const change of [{ actorID: "different-pilot" }, { shipTypeID: 51 }])
      assert.throws(() => stock.safeReturnIssuedFit({ ...a, ...change, operationID: a.id }), /SAFE_RETURN_ISSUED_FIT_REQUIRED/);
    assert.throws(() => stock.safeReturnIssuedFit({ ...a, operationID: "uncredited-after-loss" }), /SAFE_RETURN_ISSUED_FIT_REQUIRED/);
    assert.deepEqual(getIssue(corporationID, fit.token), originalIssue, "replay and refused new credit retain the exact lost operation");
    assert.equal(cargo(), 175);
    assert.equal(result.blocked, false, "a durable credit proof must allow the obsolete return to finish without resurrecting the fit");
    assert.equal(intents.get(a.id).phase, "complete");
  });
}
