"use strict";

// b31 save-fence P3b F8 / F9 (R19 VERDICT-CODE): the deciding readers of the stock table while a fence is owed.
//  F8  spawn gate: 'wait' (nothing read) -> transient refusal; boolean canDepart for the unmigrated callers takes class S
//      (one synchronous fence, then the same read) and NEVER answers false because of a pending (7667 'NO_ISSUED_OPERATIONAL_HULL'
//      grounds pilots).
//  F9  the demand latch (stockCreditedAtMs) is set only when no stock fence is owed.
// Stub ledgers: no world, no store.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
const { creditDemand } = require("../src/space/npc/ambientTraffic/livingDeploymentSettlement");
const persistence = require("../src/_secondary/persistencePending");

const FIT = [{ typeID: 587, quantity: 1 }];
const actor = { actorID: "A1", corporationID: 5, stockReservationID: "tok", stockDrawn: true, shipTypeID: 587, droneBay: null };

function supplyWith(ledgerExtra) {
  const calls = { getIssue: 0, settle: 0, gate: 0 };
  const issue = { status: "issued", actorID: "A1", shipTypeID: 587, stationID: 60001, items: FIT };
  const ledger = { deployments: { getIssue: () => { calls.getIssue += 1; return issue; } }, ...ledgerExtra(calls) };
  const supply = createDeploymentSupply({ getLedger: () => ledger, npcData: {}, getReserveDepth: () => 0, markActorDirty() {},
    getSkillTier: () => 1, requestSupply() {}, trace: { event() {}, note() {}, line() {} },
    resolveFit: () => ({ items: FIT }) });
  return { supply, calls };
}

test("F8: departureState answers 'wait' when the ledger refuses the read, and reads nothing", () => {
  const { supply, calls } = supplyWith(() => ({ stockOwedGate: () => { throw persistence.refusedError(); } }));
  assert.equal(supply.departureState([actor]), "wait");
  assert.equal(calls.getIssue, 0, "an un-saved issue never decides a spawn");
});

test("F8: departureState is yes/no from the durable read when nothing is owed", () => {
  const { supply } = supplyWith(() => ({ stockOwedGate: () => ({ outcome: "ok" }) }));
  assert.equal(supply.departureState([actor]), "yes");
  assert.equal(supply.departureState([{ ...actor, stockDrawn: false }]), "no");
});

test("F8: canDepart while owed pays ONE synchronous fence, then answers as before (true for an issued hull)", () => {
  const { supply, calls } = supplyWith(c => ({ stockOwedSettle: () => { c.settle += 1; return { outcome: "settled" }; } }));
  assert.equal(supply.canDepart([actor]), true);
  assert.equal(calls.settle, 1, "class S: the owed fence is paid before the read");
  assert.equal(calls.getIssue, 1);
});

test("F8: a fence that stays pending never turns canDepart into false (the 7667 NO_ISSUED_OPERATIONAL_HULL grounding)", () => {
  const { supply } = supplyWith(() => ({ stockOwedSettle: () => { throw persistence.pendingError({ pending: true }, "DEPLOYMENT_STOCK_FENCE_PENDING"); } }));
  assert.equal(supply.canDepart([actor]), true, "falls back to the cache read of today, an issued hull still departs");
});

test("F8: a real error from the settle step is not swallowed", () => {
  const { supply } = supplyWith(() => ({ stockOwedSettle: () => { throw new Error("DEPLOYMENT_STOCK_FENCE_FAILED"); } }));
  assert.throws(() => supply.canDepart([actor]), /DEPLOYMENT_STOCK_FENCE_FAILED/);
});

test("F8 (source pin): the spawn gate uses departureState and refuses on anything but 'yes'", () => {
  const universe = fs.readFileSync(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingUniverseRuntime.js"), "utf8");
  assert.match(universe, /deploymentSupply\.departureState\(survivors\) === "yes"/);
});

function demand() {
  return { demandID: "D1", createdAtMs: 5, status: "fulfilled", corporationID: 5, stationID: 60001, shipTypeID: 587,
    requirements: [{ typeID: 34, quantity: 3 }], fulfilledQuantities: { 34: 3 } };
}

test("F9: the demand latch is not set while the stock fence is owed; the same token replays and latches once it is clear", () => {
  let owed = true;
  const tokens = [];
  const ledger = { deployments: { credit: details => { tokens.push(details.token); return { success: true }; } }, stockOwedMark: () => (owed ? { epoch: 3, sinceMs: 1 } : null) };
  const d = demand();
  assert.equal(creditDemand(ledger, d, 1000), false, "credited in the cache only: no latch");
  assert.equal(d.stockCreditedAtMs, undefined);
  owed = false;
  assert.equal(creditDemand(ledger, d, 2000), true);
  assert.equal(d.stockCreditedAtMs, 2000);
  assert.deepEqual([...new Set(tokens)], ["replacement:D1:5"], "one token, replayed");
});

test("F9: with no owed mark (or a ledger without the API) the latch is set as before", () => {
  const ledger = { deployments: { credit: () => ({ success: true }) } };
  const d = demand();
  assert.equal(creditDemand(ledger, d, 1000), true);
  assert.equal(d.stockCreditedAtMs, 1000);
});

test("P3c-A: the departure pass settles on EVERY check - a mark that appears mid-pass is paid before the next read, once", () => {
  let owed = false, fences = 0;
  const { supply, calls } = supplyWith(c => ({ stockOwedSettle: () => { if (owed) { fences += 1; owed = false; } c.settle += 1; return { outcome: "ok" }; } }));
  const check = supply.createDeparturePass();
  assert.equal(check([actor]), true);
  assert.equal(fences, 0, "nothing owed: no fence");
  owed = true; // an issue was staged by an earlier step of the same pass
  assert.equal(check([actor]), true);
  assert.equal(fences, 1, "paid before the read that follows the staging");
  assert.equal(check([actor]), true);
  assert.equal(fences, 1, "once: the mark is clear for the rest of the pass");
  assert.equal(calls.settle, 3, "every check asked");
});
