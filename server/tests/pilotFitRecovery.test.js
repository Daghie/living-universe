"use strict";
const isolation = require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const recovery = require("../src/_secondary/pilotFitRecovery");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionDeployment } = require("../src/space/npc/ambientTraffic/livingFactionDeployment");
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const PIRATES = [500010, 500011, 500012, 500019, 500020];
const skip = reference.available ? false : reference.reason;
let serial = 0;
function items() {
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  // Small named manifest for custody arithmetic; world fixtures below use the
  // current validated, complete doctrines, including every rig and charge.
  return [ ["Merlin", 1], ["125mm Railgun I", 3], ["Antimatter Charge S", 240] ]
    .map(([name, quantity]) => ({ typeID: itemTypeIDByName(name), quantity }))
    .sort((a, b) => a.typeID - b.typeID);
}
function fixture(factionID = 500020, { missedGenesis = false, reserveDepth = 2 } = {}) {
  const corporation = employers.EMPLOYERS.find(row => row.factionID === factionID);
  assert.ok(corporation);
  const fitItems = items();
  const shipTypeID = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName("Merlin");
  const actor = { actorID: `fixture-${factionID}`, corporationID: corporation.corporationID,
    factionID, homeStationID: 20, shipTypeID, doctrineID: "fixture-current-doctrine", skillTier: "entry",
    stockDrawn: false, awaitingStockShipTypeID: shipTypeID, losses: 0, replacementCount: 0 };
  const state = { createdAtMs: 100, actors: { [actor.actorID]: actor }, flights: {}, shipLossLog: [] };
  if (missedGenesis) actor.stockGrantEligible = true;
  const grant = { corporationID: actor.corporationID, stationID: 10, token: `genesis:${actor.actorID}`, items: fitItems };
  const old = { corporationID: actor.corporationID, factionID, stationID: 10,
    token: `${actor.actorID}:0:old-doctrine`, actorID: actor.actorID, shipTypeID, items: fitItems,
    status: "returned", updatedAtMs: 200, returnSettlement: { operationID: `orphan-return:${actor.actorID}:0:old-doctrine`,
      stationID: 10, actorID: actor.actorID, receiptID: `LFR-${factionID}-1`, items: fitItems, missingItems: [] } };
  const frozen = { atMs: 1, grants: missedGenesis ? [] : [grant] };
  const dir = fs.mkdtempSync(path.join(isolation.storeRoot, `fit-recovery-${++serial}-`));
  const file = path.join(dir, "stock.sqlite");
  let disk = new DatabaseSync(file), cache = new Map(), writes = 0, failWrite = 0, failFlush = "";
  let historyReads = 0;
  disk.exec("CREATE TABLE state (key TEXT PRIMARY KEY, json TEXT NOT NULL)");
  const read = (id, fallback) => {
    if (id === "/factionCustodyByID") historyReads++;
    if (cache.has(id)) return structuredClone(cache.get(id));
    const children = [...cache].filter(([key]) => key.startsWith(id + "/"));
    return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : fallback;
  };
  const write = (id, value) => {
    writes++;
    if (writes === failWrite) return false;
    cache.set(id, structuredClone(value)); return true;
  };
  const flush = () => {
    disk.exec("BEGIN");
    try {
      disk.exec("DELETE FROM state");
      const insert = disk.prepare("INSERT INTO state VALUES (?,?)");
      let count = 0;
      for (const [id, value] of cache) {
        insert.run(id, JSON.stringify(value));
        if (failFlush === "during" && ++count === 3) throw new Error("interrupted SQLite write");
      }
      disk.exec("COMMIT");
    } catch (error) { disk.exec("ROLLBACK"); throw error; }
    if (failFlush === "after") throw new Error("lost commit reply");
  };
  const create = () => {
    const pool = createFactionResources({ read, write, remove: id => (cache.delete(id), true), flush,
      authorize: () => true, now: () => 200 });
    const deployments = createDeploymentStock({ read, write, flush, now: () => 200,
      faction: createFactionDeployment(pool, { stations: () => [] }) });
    const ledger = { deployments, factionResources: pool, isGenesisComplete: () => true,
      markGenesisComplete: () => {}, factionAccess: { configure: () => {} } };
    const supply = createDeploymentSupply({ getLedger: () => ledger, resolveFit: () => ({ shipTypeID, items: fitItems }),
      markActorDirty: () => {}, getReserveDepth: () => reserveDepth, getSkillTier: () => "entry" });
    return { ledger, supply, pool };
  };
  let runtime = create();
  cache.set("/deploymentGenesis", frozen);
  // A legacy genesis's return already exists at the old station. The pool also
  // has another pilot's complete stock at the current home. Neither is borrowed.
  if (!missedGenesis) {
    cache.set("/factionCustodyByID/old", old);
    runtime.pool.credit({ ...grant, authority: "living-universe-genesis" });
  }
  runtime.pool.credit({ ...grant, stationID: 20, token: "another-pilot-stock",
    actorID: "another-pilot", items: fitItems.map(item => ({ ...item, quantity: item.quantity * 4 })) });
  const restart = () => {
    disk.close(); disk = new DatabaseSync(file);
    cache = new Map(disk.prepare("SELECT key,json FROM state").all().map(row => [row.key, JSON.parse(row.json)]));
    runtime = create(); return runtime;
  };
  return { actor, state, frozen, old, grant, fitItems, shipTypeID, read, write, flush, restart,
    runtime: () => runtime, close: () => disk.close(), historyReads: () => historyReads,
    failWrite: delta => { failWrite = writes + delta; }, failFlush: mode => { failFlush = mode; },
    clearFailure: () => { failWrite = 0; failFlush = ""; } };
}
const units = rows => rows.reduce((sum, row) => sum + row.quantity, 0);

// Astra's 3 Oct adversarial probes. The owner's decision in issue #257,
// issue 257,
// explicitly makes a reused-number pilot eligible ONCE without continuity.
test("a reused actor number with an unfulfilled current-world fit is eligible once", { skip }, () => {
  const h = fixture();
  try {
    h.state.createdAtMs = 300;
    h.actor.pilot = { characterID: 999999, characterName: "Different new pilot" };
    const assessment = recovery.classifyPilot(h.actor,
      recovery.indexHistory(h.state, h.frozen, [h.old]).get(h.actor.actorID));
    assert.equal(assessment.classification, "our-error-rebuild-or-displacement",
      "owner decision 3 Oct 2026: same-person continuity is not required");
    assert.ok(assessment.evidence.some(row => row.receiptID === h.old.returnSettlement.receiptID));
    const token = recovery.recoveryToken(h.state, h.actor);
    assert.equal(token, recovery.recoveryToken({ createdAtMs: 100 }, h.actor), "claim belongs to the slot, not an epoch");
    const first = h.runtime().supply.initialize(h.state, 301);
    assert.equal(first.recovered, 1); assert.equal(first.itemsGranted, units(h.fitItems) * 3);
    h.restart();
    assert.equal(h.runtime().supply.initialize(h.state, 302).recovered, 0);
    assert.equal(h.runtime().pool.listCustody().filter(op => op.authority === recovery.AUTHORITY).length, 1);
  } finally { h.close(); }
});

test("a later rebuild and orphan return cannot consume a corrected slot again, even under another employer", { skip }, () => {
  for (const moveEmployer of [false, true]) {
    const h = fixture();
    try {
      const original = structuredClone(h.actor);
      const first = h.runtime().supply.initialize(h.state, 200);
      assert.equal(first.recovered, 1);
      const newActor = { ...original, pilot: { characterID: 999998, characterName: "Replacement world identity" } };
      if (moveEmployer) newActor.corporationID = employers.EMPLOYERS.find(row => row.factionID === original.factionID &&
        row.corporationID !== original.corporationID).corporationID;
      h.state.actors = { [newActor.actorID]: newActor }; h.state.createdAtMs = 300;
      h.restart();
      const orphan = require("../src/space/npc/ambientTraffic/livingOrphanIssueReturn")
        .returnOrphanedIssues({ ledger: h.runtime().ledger, state: h.state, nowMs: 301 });
      assert.deepEqual(orphan, { found: 1, returned: 1, failed: 0 });
      const second = h.runtime().supply.initialize(h.state, 302);
      assert.equal(second.recovered, 0, "owner decision: once per pilot slot across ALL epochs and employers");
      assert.equal(second.granted, 0); assert.equal(second.itemsGranted, 0);
      assert.equal(newActor.stockFitRecovery.status, "requires-freight-or-review");
      assert.equal(h.runtime().pool.listCustody().filter(op => op.authority === recovery.AUTHORITY).length, 1);
      h.restart();
      assert.equal(h.runtime().supply.initialize(h.state, 303).recovered, 0);
      assert.equal(newActor.stockFitRecovery.status, "requires-freight-or-review");
    } finally { h.close(); }
  }
});

test("a legacy epoch-scoped correction consumes the slot across worlds and corporations", { skip }, () => {
  const h = fixture();
  try {
    const oldCorporation = h.actor.corporationID;
    const legacyToken = `fit-recovery:1:100:${h.actor.actorID}`;
    h.runtime().ledger.deployments.credit({ corporationID: oldCorporation, stationID: 10,
      token: legacyToken, actorID: h.actor.actorID, shipTypeID: h.shipTypeID,
      items: recovery.grantItems({ items: h.fitItems }, [], recovery.copiesPerPilot(2)), authority: recovery.AUTHORITY,
      fitRecovery: { revision: 1, worldCreatedAtMs: 100, classification: "our-error-displacement", evidence: [] } });
    h.state.createdAtMs = 300;
    h.actor.corporationID = employers.EMPLOYERS.find(row => row.factionID === h.actor.factionID &&
      row.corporationID !== oldCorporation).corporationID;
    // Detailed receipts can age out; the permanent custody claim still vetoes.
    h.write("/factionReceiptsByID", {}); h.flush(); h.restart();
    assert.equal(h.runtime().pool.listReceipts().length, 0);
    const result = h.runtime().supply.initialize(h.state, 302);
    assert.equal(result.recovered, 0); assert.equal(result.granted, 0); assert.equal(result.itemsGranted, 0);
    assert.equal(h.actor.stockFitRecovery.status, "requires-freight-or-review");
    assert.equal(h.actor.stockFitRecovery.token, legacyToken);
    assert.equal(h.runtime().pool.listCustody().filter(op => op.authority === recovery.AUTHORITY).length, 1);
  } finally { h.close(); }
});

for (const moveEmployer of [false, true]) test(`a missed-genesis correction consumes the slot after a rebuild and ${moveEmployer ? "employer" : "home"} change`, { skip }, () => {
  const h = fixture(500020, { missedGenesis: true });
  try {
    const first = h.runtime().supply.initialize(h.state, 200);
    assert.equal(first.granted, 1); assert.equal(first.recovered, 0); assert.equal(first.issued, 1);
    const token = `pilot-genesis:${h.actor.actorID}`;
    const credit = h.runtime().pool.getOperation(h.actor.corporationID, token);
    assert.equal(credit.fitRecovery.classification, "our-error-genesis");
    h.state.createdAtMs = 300;
    h.actor.homeStationID = 30; h.actor.stockLocationStationID = 30;
    h.actor.stockDrawn = false; h.actor.stockReservationID = null;
    h.actor.awaitingStockShipTypeID = h.shipTypeID;
    delete h.actor.stockFitRecovery;
    if (moveEmployer) h.actor.corporationID = employers.EMPLOYERS.find(row =>
      row.factionID === h.actor.factionID && row.corporationID !== h.actor.corporationID).corporationID;
    h.write("/factionReceiptsByID", {}); h.flush(); h.restart();
    const orphan = require("../src/space/npc/ambientTraffic/livingOrphanIssueReturn")
      .returnOrphanedIssues({ ledger: h.runtime().ledger, state: h.state, nowMs: 301 });
    assert.deepEqual(orphan, { found: 1, returned: 1, failed: 0 });
    const balances = h.runtime().pool.listBalances();
    const second = h.runtime().supply.initialize(h.state, 302);
    assert.equal(second.granted, 0); assert.equal(second.recovered, 0); assert.equal(second.itemsGranted, 0);
    assert.equal(h.actor.stockFitRecovery.status, "requires-freight-or-review");
    assert.equal(h.actor.stockFitRecovery.token, token);
    assert.equal(h.runtime().pool.listCustody().filter(op => op.actorID === h.actor.actorID &&
      op.status === "credited").length, 1);
    assert.deepEqual(h.runtime().pool.listBalances(), balances);
    h.restart();
    assert.equal(h.runtime().supply.initialize(h.state, 303).recovered, 0);
    assert.deepEqual(h.runtime().pool.listBalances(), balances);
  } finally { h.close(); }
});

test("ordinary fresh genesis without correction metadata does not consume the correction allowance", { skip }, () => {
  const h = fixture();
  try {
    const original = h.runtime().pool.listCustody().find(op => op.authority === "living-universe-genesis");
    assert.ok(original); assert.equal(original.fitRecovery, undefined);
    h.state.createdAtMs = 300;
    const result = h.runtime().supply.initialize(h.state, 301);
    assert.equal(result.recovered, 1);
    assert.equal(h.runtime().pool.listCustody().filter(op => op.authority === recovery.AUTHORITY).length, 1);
  } finally { h.close(); }
});

test("a preserved pilot identity stranded by an employer move receives its first correction", { skip }, () => {
  const h = fixture();
  try {
    const identity = h.actor.pilot = { characterID: 999997, characterName: "Retained pilot" };
    const originalCorporation = h.actor.corporationID;
    h.actor.homeStationID = 10;
    const token = `${h.actor.actorID}:0:${h.actor.doctrineID}`;
    const details = { corporationID: originalCorporation, stationID: 10, token, actorID: h.actor.actorID,
      shipTypeID: h.shipTypeID, items: h.fitItems };
    assert.equal(h.runtime().ledger.deployments.reserve(details).success, true);
    assert.equal(h.runtime().ledger.deployments.issue(details).success, true);
    h.actor.stockReservationID = token; h.actor.stockDrawn = true;
    h.actor.corporationID = employers.EMPLOYERS.find(row => row.factionID === h.actor.factionID &&
      row.corporationID !== originalCorporation).corporationID;
    h.actor.homeStationID = 20; h.actor.stockReservationID = null; h.actor.stockDrawn = false;
    assert.equal(h.actor.pilot, identity, "the actor and character survived the employer move");
    const orphan = require("../src/space/npc/ambientTraffic/livingOrphanIssueReturn")
      .returnOrphanedIssues({ ledger: h.runtime().ledger, state: h.state, nowMs: 201 });
    assert.deepEqual(orphan, { found: 1, returned: 1, failed: 0 });
    const oldStock = h.runtime().pool.listBalances().filter(row => row.stationID === 10);
    const result = h.runtime().supply.initialize(h.state, 202);
    assert.equal(result.recovered, 1); assert.equal(result.itemsGranted, units(h.fitItems) * 3);
    assert.equal(h.runtime().supply.canDepart([h.actor]), true);
    assert.deepEqual(h.runtime().pool.listBalances().filter(row => row.stationID === 10), oldStock);
    assert.equal(h.actor.pilot, identity);
  } finally { h.close(); }
});

test("partial current-home custody cannot mint another full entitlement", { skip }, () => {
  const h = fixture();
  try {
    const token = `${h.actor.actorID}:0:${h.actor.doctrineID}`;
    const details = { corporationID: h.actor.corporationID, stationID: 20, token,
      actorID: h.actor.actorID, shipTypeID: h.shipTypeID, items: [h.fitItems.find(item => item.typeID === h.shipTypeID)] };
    assert.equal(h.runtime().pool.reserve(details).success, true);
    h.actor.stockReservationID = token;
    const result = h.runtime().supply.initialize(h.state, 200);
    assert.equal(result.recovered, 0); assert.equal(result.granted, 0);
    assert.equal(h.actor.awaitingStockShipTypeID, h.shipTypeID);
  } finally { h.close(); }
});

test("classification requires positive displacement or genesis evidence and loss evidence wins", { skip }, () => {
  const h = fixture();
  try {
    const indexed = recovery.indexHistory(h.state, h.frozen, [h.old]);
    assert.equal(recovery.classifyPilot(h.actor, indexed.get(h.actor.actorID)).classification, "our-error-rebuild-or-displacement");
    assert.equal(recovery.classifyPilot(h.actor).classification, "unclear", "absence is not a genesis error receipt");
    assert.equal(recovery.classifyPilot({ ...h.actor, stockGrantEligible: true }).classification, "our-error-genesis");
    const realLoss = { ...h.old, status: "lost", lossSettlement: { receiptID: "loss-1" } };
    for (const actor of [{ ...h.actor, losses: 1 }, { ...h.actor, replacementCount: 1 }]) {
      assert.equal(recovery.classifyPilot(actor, indexed.get(h.actor.actorID)).classification, "real-loss");
    }
    assert.equal(recovery.classifyPilot(h.actor, recovery.indexHistory(h.state, h.frozen, [h.old, realLoss])
      .get(h.actor.actorID)).classification, "real-loss");
    const oldEpochLoss = { ...realLoss, updatedAtMs: h.state.createdAtMs - 1 };
    assert.equal(recovery.classifyPilot(h.actor, recovery.indexHistory(h.state, h.frozen, [oldEpochLoss])
      .get(h.actor.actorID)).classification, "unclear", "another world's actor number cannot prove this pilot lost a fit");
    const damaged = structuredClone(h.old); damaged.returnSettlement.missingItems = [h.fitItems[0]];
    assert.equal(recovery.classifyPilot(h.actor, recovery.indexHistory(h.state, h.frozen, [damaged])
      .get(h.actor.actorID)).classification, "real-loss");
    const incomplete = structuredClone(h.old); delete incomplete.returnSettlement.receiptID;
    assert.equal(recovery.classifyPilot(h.actor, recovery.indexHistory(h.state, h.frozen, [incomplete])
      .get(h.actor.actorID)).classification, "unclear");
    const wrongPilot = structuredClone(h.old); wrongPilot.returnSettlement.actorID = "another-pilot";
    assert.equal(recovery.classifyPilot(h.actor, recovery.indexHistory(h.state, h.frozen, [wrongPilot])
      .get(h.actor.actorID)).classification, "unclear", "a return must name the same actor slot as its custody");
    const wrongEmployer = { ...h.actor, corporationID: employers.EMPLOYERS.find(row => row.factionID !== h.actor.factionID).corporationID };
    assert.equal(recovery.classifyPilot(wrongEmployer, indexed.get(h.actor.actorID)).classification, "unclear",
      "old same-faction stock cannot authorize a grant to a different-faction employer");
    assert.equal(recovery.classifyPilot({ ...h.actor, retirementReplacementOperationID: "retirement" },
      indexed.get(h.actor.actorID)).classification, "unclear");
  } finally { h.close(); }
});

test("each pirate faction receives three generated fits without changing old or other pilots' stock; restart is a no-op", { skip }, () => {
  for (const factionID of PIRATES) {
    const h = fixture(factionID);
    try {
      const before = h.runtime().pool.available(factionID, h.shipTypeID, 20);
      const oldBefore = h.runtime().pool.available(factionID, h.shipTypeID, 10);
      const result = h.runtime().supply.initialize(h.state, 200);
      assert.equal(result.recovered, 1);
      assert.equal(result.itemsGranted, units(h.fitItems) * 3);
      assert.equal(result.issued, 1);
      assert.equal(h.runtime().supply.canDepart([h.actor]), true);
      assert.equal(h.runtime().pool.available(factionID, h.shipTypeID, 20), before + 2);
      assert.equal(h.runtime().pool.available(factionID, h.shipTypeID, 10), oldBefore);
      const token = recovery.recoveryToken(h.state, h.actor);
      const receipt = h.runtime().pool.listReceipts().find(row => row.token === token);
      assert.equal(receipt.fitRecovery.classification, "our-error-rebuild-or-displacement");
      assert.deepEqual(receipt.fitRecovery.evidence.filter(row => row.receiptID).map(row => row.receiptID), [h.old.returnSettlement.receiptID]);
      const balances = h.runtime().pool.listBalances();
      h.restart();
      const repeat = h.runtime().supply.initialize(h.state, 300);
      assert.equal(repeat.recovered, 0); assert.equal(repeat.issued, 0);
      assert.deepEqual(h.runtime().pool.listBalances(), balances);
      assert.equal(h.runtime().pool.listReceipts().filter(row => row.token === token).length, 1);
    } finally { h.close(); }
  }
});

test("a missed initial entitlement gets exactly one issue and two spares, never both genesis and recovery credits", { skip }, () => {
  const h = fixture(500020, { missedGenesis: true });
  try {
    const history = recovery.indexHistory(h.state, h.frozen, h.runtime().pool.listCustody());
    assert.equal(recovery.classifyPilot(h.actor, history.get(h.actor.actorID)).classification, "our-error-genesis");
    const before = h.runtime().pool.listBalances();
    const result = h.runtime().supply.initialize(h.state, 200);
    assert.equal(result.granted, 1); assert.equal(result.recovered, 0); assert.equal(result.issued, 1);
    const receipt = h.runtime().pool.listReceipts().find(row => row.token === `pilot-genesis:${h.actor.actorID}`);
    assert.equal(receipt.fitRecovery.classification, "our-error-genesis");
    assert.deepEqual(receipt.fitRecovery.heldItems, []);
    for (const item of h.fitItems) {
      const held = before.find(row => row.stationID === 20 && row.typeID === item.typeID)?.available || 0;
      assert.equal(h.runtime().pool.available(h.actor.factionID, item.typeID, 20), held + item.quantity * 2);
    }
    const after = h.runtime().pool.listBalances();
    h.restart();
    assert.equal(h.runtime().supply.initialize(h.state, 300).granted, 0);
    assert.deepEqual(h.runtime().pool.listBalances(), after);
    // The original growth flag survives saves. A later home/employer move must
    // not make it a fresh genesis beneficiary or strand custody without a flag.
    h.actor.homeStationID = 30;
    h.actor.corporationID = employers.EMPLOYERS.find(row => row.factionID === h.actor.factionID &&
      row.corporationID !== h.actor.corporationID).corporationID;
    const moved = h.runtime().supply.initialize(h.state, 400);
    assert.equal(moved.granted, 0); assert.equal(moved.recovered, 0);
    assert.equal(h.actor.stockFitRecovery.status, "requires-freight-or-review");
    assert.equal(h.runtime().pool.available(h.actor.factionID, h.shipTypeID, 30), 0);
  } finally { h.close(); }
});

test("a stale initial-entitlement flag cannot grant stock after a real loss or unresolved custody", { skip }, () => {
  for (const mode of ["loss-counter", "lost-custody", "old-world-loss"]) {
    const h = fixture(500020, { missedGenesis: true });
    try {
      if (mode === "loss-counter") h.actor.losses = 1;
      else h.write("/factionCustodyByID/old", { ...h.old, status: "lost",
        updatedAtMs: mode === "old-world-loss" ? 90 : 200 });
      const before = h.runtime().pool.listBalances();
      const result = h.runtime().supply.initialize(h.state, 200);
      assert.equal(result.granted, 0); assert.equal(result.recovered, 0);
      // Ordinary draw may spend existing faction stock. No generated credit is
      // allowed under either genesis or correction authority.
      assert.equal(h.runtime().pool.listCustody().filter(row =>
        [recovery.AUTHORITY, "living-universe-genesis"].includes(row.authority)).length, 0);
      for (const item of h.fitItems) {
        const held = before.find(row => row.stationID === 20 && row.typeID === item.typeID)?.available || 0;
        assert.equal(h.runtime().pool.available(h.actor.factionID, item.typeID, 20), held - item.quantity);
      }
    } finally { h.close(); }
  }
});

test("a late initial entitlement subtracts this pilot's complete fit already issued at the current home", { skip }, () => {
  const h = fixture(500020, { missedGenesis: true });
  try {
    const token = `${h.actor.actorID}:0:${h.actor.doctrineID}`;
    const details = { corporationID: h.actor.corporationID, stationID: 20,
      token, actorID: h.actor.actorID, shipTypeID: h.shipTypeID, items: h.fitItems };
    h.runtime().pool.reserve(details); h.runtime().pool.issue(details);
    h.actor.stockDrawn = true; h.actor.stockReservationID = token; h.actor.awaitingStockShipTypeID = 0;
    const before = h.runtime().pool.listBalances();
    const result = h.runtime().supply.initialize(h.state, 200);
    assert.equal(result.granted, 1); assert.equal(result.recovered, 0); assert.equal(result.issued, 0);
    assert.deepEqual(h.runtime().pool.getOperation(h.actor.corporationID, `pilot-genesis:${h.actor.actorID}`).items,
      h.fitItems.map(item => ({ ...item, quantity: item.quantity * 2 })));
    const receipt = h.runtime().pool.listReceipts().find(row => row.token === `pilot-genesis:${h.actor.actorID}`);
    assert.deepEqual(receipt.fitRecovery.heldItems, h.fitItems);
    assert.deepEqual(receipt.fitRecovery.entitlementItems, h.fitItems.map(item => ({ ...item, quantity: item.quantity * 3 })));
    for (const item of h.fitItems) {
      const held = before.find(row => row.stationID === 20 && row.typeID === item.typeID)?.available || 0;
      assert.equal(h.runtime().pool.available(h.actor.factionID, item.typeID, 20), held + item.quantity * 2);
    }
    assert.equal(h.runtime().supply.canDepart([h.actor]), true);
    const after = h.runtime().pool.listBalances(); h.restart();
    assert.equal(h.runtime().supply.initialize(h.state, 300).granted, 0);
    assert.deepEqual(h.runtime().pool.listBalances(), after);
  } finally { h.close(); }
});

test("101 IND-M3: at reserve depth 0 a pilot already holding its complete ship is skipped, others are still granted", { skip }, () => {
  const h = fixture(500020, { missedGenesis: true, reserveDepth: 0 });
  try {
    const token = `${h.actor.actorID}:0:${h.actor.doctrineID}`;
    const details = { corporationID: h.actor.corporationID, stationID: 20,
      token, actorID: h.actor.actorID, shipTypeID: h.shipTypeID, items: h.fitItems };
    h.runtime().pool.reserve(details); h.runtime().pool.issue(details);
    h.actor.stockDrawn = true; h.actor.stockReservationID = token; h.actor.awaitingStockShipTypeID = 0;
    const other = { ...h.actor, actorID: `${h.actor.actorID}-b`, stockDrawn: false, stockReservationID: null,
      awaitingStockShipTypeID: h.shipTypeID };
    h.state.actors[other.actorID] = other;
    const before = h.runtime().pool.listBalances();
    const result = h.runtime().supply.initialize(h.state, 200);
    assert.equal(result.granted, 1); assert.equal(result.recovered, 0); assert.equal(result.issued, 1);
    assert.equal(h.runtime().pool.getOperation(h.actor.corporationID, `pilot-genesis:${h.actor.actorID}`), null);
    assert.deepEqual(h.runtime().pool.getOperation(other.corporationID, `pilot-genesis:${other.actorID}`).items, h.fitItems);
    assert.deepEqual(h.runtime().pool.listBalances(), before, "the one new copy is issued to its pilot; nothing else moves");
    assert.equal(h.runtime().supply.canDepart([h.actor, other]), true);
    h.restart();
    assert.equal(h.runtime().supply.initialize(h.state, 300).granted, 0);
    assert.deepEqual(h.runtime().pool.listBalances(), before);
  } finally { h.close(); }
});

test("101 IND-M3: a recovered pilot gets the same number of copies as genesis, 1 + reserve depth", { skip }, () => {
  for (const reserveDepth of [0, 5]) {
    const h = fixture(500020, { reserveDepth });
    try {
      const result = h.runtime().supply.initialize(h.state, 200);
      assert.equal(result.recovered, 1);
      assert.equal(result.itemsGranted, units(h.fitItems) * (1 + reserveDepth), `depth ${reserveDepth}`);
      const credit = h.runtime().pool.getOperation(h.actor.corporationID, recovery.recoveryToken(h.state, h.actor));
      assert.equal(credit.fitRecovery.copies, 1 + reserveDepth);
    } finally { h.close(); }
  }
});

test("grant amount subtracts only this pilot's complete current-home custody", { skip }, () => {
  const h = fixture();
  try {
    const issue = { corporationID: h.actor.corporationID, stationID: 20,
      token: `${h.actor.actorID}:0:${h.actor.doctrineID}`, actorID: h.actor.actorID,
      shipTypeID: h.shipTypeID, items: h.fitItems };
    h.runtime().pool.reserve(issue); h.runtime().pool.issue(issue);
    h.actor.stockReservationID = issue.token;
    // A saved pending actor flag may lag its complete, durable issued package.
    const result = h.runtime().supply.initialize(h.state, 200);
    assert.equal(result.itemsGranted, units(h.fitItems) * 2);
    assert.equal(h.runtime().supply.canDepart([h.actor]), true);
    assert.deepEqual(h.runtime().pool.getOperation(h.actor.corporationID, recovery.recoveryToken(h.state, h.actor)).items,
      h.fitItems.map(item => ({ ...item, quantity: item.quantity * 2 })));
    assert.deepEqual(recovery.grantItems({ items: h.fitItems }, h.fitItems.map(item => ({ ...item, quantity: item.quantity * 3 })), recovery.copiesPerPilot(2)), []);
  } finally { h.close(); }
});

test("partial row writes roll back all grant and actor changes, then an explicit repaired retry grants once", { skip }, () => {
  const h = fixture();
  try {
    const before = structuredClone(h.state), balances = h.runtime().pool.listBalances();
    h.failWrite(4);
    assert.throws(() => h.runtime().supply.initialize(h.state, 200), /RESOURCE_WRITE_FAILED/);
    assert.deepEqual(h.state, before);
    assert.deepEqual(h.runtime().pool.listBalances(), balances);
    h.clearFailure(); h.restart();
    assert.deepEqual(h.runtime().pool.listBalances(), balances);
    assert.equal(h.runtime().supply.initialize(h.state, 300).recovered, 1);
    h.restart(); assert.equal(h.runtime().supply.initialize(h.state, 400).recovered, 0);
  } finally { h.close(); }
});

test("interrupted SQLite transaction and a committed write with a lost reply leave no half or duplicate grant across restart", { skip }, () => {
  for (const missedGenesis of [false, true]) for (const mode of ["during", "after"]) {
    const h = fixture(500020, { missedGenesis });
    try {
      h.actor.stockLocationStationID = 10; // a persisted draw address at the old home
      const before = structuredClone(h.state), beforeAvailable = h.runtime().pool.available(h.actor.factionID, h.shipTypeID, 20);
      h.failFlush(mode);
      assert.throws(() => h.runtime().supply.initialize(h.state, 200), /interrupted SQLite write|lost commit reply/);
      assert.deepEqual(h.state, before, "no in-memory departure authority after a failed fence");
      h.clearFailure(); h.restart();
      const result = h.runtime().supply.initialize(h.state, 300);
      assert.equal(result.recovered, !missedGenesis && mode === "during" ? 1 : 0);
      assert.equal(result.granted, missedGenesis && mode === "during" ? 1 : 0);
      assert.equal(h.runtime().pool.available(h.actor.factionID, h.shipTypeID, 20), beforeAvailable + 2);
      assert.equal(h.runtime().supply.canDepart([h.actor]), true);
      assert.equal(h.actor.stockLocationStationID, h.actor.homeStationID);
      const token = missedGenesis ? `pilot-genesis:${h.actor.actorID}` : recovery.recoveryToken(h.state, h.actor);
      assert.equal(h.runtime().pool.listReceipts().filter(row => row.token === token).length, 1);
    } finally { h.close(); }
  }
});

test("real losses and unclear history receive no grant; a second home move is flagged and never generates another", { skip }, () => {
  for (const loss of [true, false]) {
    const h = fixture();
    try {
      if (loss) h.actor.losses = 1;
      else { h.write("/deploymentGenesis", { atMs: 1, grants: [] }); h.write("/factionCustodyByID/old", { ...h.old, status: "cancelled" }); h.flush(); }
      assert.equal(h.runtime().supply.initialize(h.state, 200).recovered, 0);
      assert.equal(h.runtime().pool.listCustody().filter(row => row.authority === recovery.AUTHORITY).length, 0);
    } finally { h.close(); }
  }
  const h = fixture();
  try {
    h.runtime().supply.initialize(h.state, 200);
    h.actor.homeStationID = 30;
    h.restart();
    assert.equal(h.runtime().supply.initialize(h.state, 300).recovered, 0);
    assert.equal(h.actor.stockFitRecovery.status, "requires-freight-or-review");
    assert.equal(h.runtime().pool.listCustody().filter(row => row.authority === recovery.AUTHORITY).length, 1);
    assert.equal(h.runtime().pool.available(h.actor.factionID, h.shipTypeID, 30), 0);
  } finally { h.close(); }
});

test("stale actor generations skip every settled token before issuing one corrected home fit", { skip }, () => {
  const h = fixture();
  try {
    for (let generation = 0; generation < 3; generation++) {
      const token = `${h.actor.actorID}:${generation}:${h.actor.doctrineID}`;
      const details = { corporationID: h.actor.corporationID, stationID: 10,
        token, actorID: h.actor.actorID, shipTypeID: h.shipTypeID, items: h.fitItems };
      assert.equal(h.runtime().ledger.deployments.reserve(details).success, true);
      assert.equal(h.runtime().ledger.deployments.issue(details).success, true);
      assert.equal(h.runtime().ledger.deployments.returnFit({ ...details,
        operationID: `orphan-return:${token}`, remainingItems: h.fitItems, nowMs: 150 + generation }).success, true);
    }
    const result = h.runtime().supply.initialize(h.state, 200);
    assert.equal(result.recovered, 1); assert.equal(result.issued, 1);
    assert.equal(h.actor.stockGeneration, 3);
    assert.equal(h.actor.stockBaseStationID, h.actor.homeStationID);
    assert.equal(h.runtime().supply.canDepart([h.actor]), true);
    assert.equal(h.runtime().pool.available(h.actor.factionID, h.shipTypeID, 20), 6);
    assert.equal(h.runtime().pool.available(h.actor.factionID, h.shipTypeID, 10), 1);
  } finally { h.close(); }
});

test("one reconciliation indexes unrelated custody once, without per-pilot whole-table reads", { skip }, () => {
  const h = fixture();
  try {
    for (let i = 0; i < 10000; i++) h.write(`/factionCustodyByID/unrelated-${i}`, { actorID: `unrelated-${i}`, token: `unrelated-${i}`, status: "lost" });
    const reconcile = recovery.createPilotFitRecovery({ getLedger: () => h.runtime().ledger,
      resolveFit: () => ({ items: h.fitItems }), markActorDirty: () => {}, getReserveDepth: () => 2 });
    const reads = h.historyReads();
    h.runtime().pool.transaction(() => reconcile.reconcile(h.state, 200, h.frozen));
    assert.equal(h.historyReads() - reads, 1);
  } finally { h.close(); }
});

test("the ledger rejects a returned flush failure before acknowledging a cached recovery token", { skip }, () => {
  const h = fixture();
  try {
    let fail = true;
    const repo = { ensureTable: () => {},
      read: (_table, id) => ({ success: true, data: h.read(id, null) }),
      write: (_table, id, value) => ({ success: h.write(id, value) }),
      remove: (_table, id) => ({ success: h.write(id, null) }),
      flushTableSync: () => fail ? { success: false, errorMsg: "fixture fence rejected" } : (h.flush(), { success: true }) };
    const ledger = require("../src/space/npc/ambientTraffic/livingCorporationStock")
      .createCorporationStockLedger({ repo, authorizeFactionBase: () => true });
    const details = { corporationID: h.actor.corporationID, stationID: h.actor.homeStationID,
      token: recovery.recoveryToken(h.state, h.actor), actorID: h.actor.actorID,
      items: recovery.grantItems({ items: h.fitItems }, [], recovery.copiesPerPilot(2)), authority: recovery.AUTHORITY };
    assert.throws(() => ledger.deployments.credit(details), /fixture fence rejected/);
    assert.throws(() => ledger.deployments.getIssue(details.corporationID, details.token), /fixture fence rejected/);
    fail = false;
    assert.equal(ledger.deployments.credit(details).replayed, true);
    assert.equal(ledger.factionResources.listReceipts().filter(row => row.token === details.token).length, 1);
  } finally { h.close(); }
});
