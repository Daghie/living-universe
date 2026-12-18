"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");

function fixture() {
  const rows = new Map();
  let fail = false;
  const create = () => createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => {
      if (fail) return false;
      rows.set(key, structuredClone(row));
      return true;
    },
    now: () => 100,
  });
  return { create, fail: () => { fail = true; }, resume: () => { fail = false; } };
}
const items = [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 }, { typeID: 3, quantity: 100 }];
const supply = { corporationID: 42, stationID: 10, token: "delivery-1", items };
const fit = { ...supply, token: "pilot-1-ship-1", actorID: "pilot-1", shipTypeID: 1 };

test("a hull without every fitting and charge cannot be reserved", () => {
  const ledger = fixture().create();
  ledger.credit({ ...supply, items: items.slice(0, 2) });
  const before = ledger.get(42);
  assert.equal(ledger.reserve(fit).success, false);
  assert.deepEqual(ledger.get(42), before);
});

test("stock at another base or corporation cannot supply a departure", () => {
  const ledger = fixture().create();
  ledger.credit(supply);
  assert.equal(ledger.reserve({ ...fit, stationID: 11 }).success, false);
  assert.equal(ledger.reserve({ ...fit, corporationID: 43 }).success, false);
  assert.equal(ledger.reserve(fit).success, true);
});

test("cancelling a complete reservation releases it once across restart", () => {
  const world = fixture();
  let ledger = world.create();
  ledger.credit(supply);
  ledger.reserve(fit);
  assert.equal(ledger.get(42).bases[10][2], 0);
  ledger.cancel(fit);
  ledger = world.create();
  assert.equal(ledger.cancel(fit).replayed, true);
  assert.equal(ledger.get(42).bases[10][2], 3);
  assert.equal(ledger.issue(fit).success, false);
});

test("issued and lost hulls settle once and a real delivery restores deployment", () => {
  const world = fixture();
  let ledger = world.create();
  ledger.credit(supply);
  ledger.reserve(fit);
  ledger.issue(fit);
  ledger = world.create();
  ledger.issue(fit);
  assert.equal(ledger.get(42).hulls[1].issued, 1);
  ledger.lose(fit);
  ledger.lose(fit);
  assert.equal(ledger.get(42).hulls[1].lost, 1);
  assert.equal(ledger.returnFit(fit).success, false);
  const next = { ...fit, token: "pilot-1-ship-2" };
  assert.equal(ledger.reserve(next).success, false);
  ledger.credit({ ...supply, token: "delivery-2" });
  assert.equal(ledger.reserve(next).success, true);
});

test("an intact issued fit returns once across a crash and replay", () => {
  const world = fixture();
  let ledger = world.create();
  ledger.credit(supply);
  ledger.reserve(fit);
  ledger.issue(fit);
  const returned = { ...fit, stationID: 10, operationID: "allocation-retire-pilot-1" };
  assert.equal(ledger.returnFit(returned).success, true);

  // The returned token is the durable stock authority. Replaying it after a
  // restart acknowledges the same transition instead of crediting the fit twice.
  ledger = world.create();
  const replay = ledger.returnFit(returned);
  assert.equal(replay.success, true);
  assert.equal(replay.replayed, true);
  assert.equal(ledger.get(42).hulls[1].issued, 0);
  assert.equal(ledger.get(42).hulls[1].returned, 1);
  assert.equal(ledger.get(42).bases[10][1], 1);
  assert.equal(ledger.get(42).bases[10][2], 3);
  assert.equal(ledger.get(42).bases[10][3], 100);
});

test("a retirement return credits only surviving modules, ammunition and drones", () => {
  const world = fixture();
  let ledger = world.create();
  const issuedItems = [...items, { typeID: 4, quantity: 5 }];
  const issuedSupply = { ...supply, items: issuedItems };
  const issuedFit = { ...fit, items: issuedItems };
  ledger.credit(issuedSupply);
  ledger.reserve(issuedFit);
  ledger.issue(issuedFit);
  const remainingItems = [
    { typeID: 1, quantity: 1 },
    { typeID: 2, quantity: 2 },
    { typeID: 3, quantity: 40 },
    { typeID: 4, quantity: 2 },
  ];
  const returned = ledger.returnFit({
    ...issuedFit,
    operationID: "allocation-retirement:2:1000:flight-1",
    allocationRevision: 2,
    flightID: "flight-1",
    remainingItems,
  });
  assert.equal(returned.success, true);
  assert.deepEqual(returned.receipt.items, remainingItems);
  assert.deepEqual(returned.receipt.missingItems, [
    { typeID: 2, quantity: 1 },
    { typeID: 3, quantity: 60 },
    { typeID: 4, quantity: 3 },
  ]);
  assert.equal(ledger.get(42).bases[10][2], 2);
  assert.equal(ledger.get(42).bases[10][3], 40);
  assert.equal(ledger.get(42).bases[10][4], 2);

  ledger = world.create();
  const replay = ledger.returnFit({
    ...issuedFit,
    operationID: "allocation-retirement:2:1000:flight-1",
    remainingItems,
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.receipt.receiptID, returned.receipt.receiptID);
  assert.throws(() => ledger.returnFit({
    ...issuedFit,
    operationID: "allocation-retirement:2:1000:flight-1",
    remainingItems: issuedItems,
  }), /RETURN_COLLISION/);
});

test("a transfer credits only delivered stock and a replay cannot duplicate it", () => {
  const world = fixture();
  let ledger = world.create();
  ledger.credit(supply);
  const transfer = { ...supply, token: "haul-1", destinationStationID: 11 };
  ledger.transfer(transfer);
  assert.equal(ledger.get(42).bases[10][1], 0);
  assert.equal(ledger.get(42).bases[11], undefined);
  ledger = world.create();
  ledger.transfer(transfer);
  ledger.settleTransfer({ ...transfer, delivered: true });
  ledger.settleTransfer({ ...transfer, delivered: true });
  assert.equal(ledger.get(42).bases[11][1], 1);
  assert.equal(ledger.settleTransfer({ ...transfer, delivered: false }).success, false);
});

test("a failed write leaves both stock and its settlement token unchanged", () => {
  const world = fixture();
  const ledger = world.create();
  world.fail();
  assert.throws(() => ledger.credit(supply), /WRITE_FAILED/);
  assert.deepEqual(ledger.get(42).bases, {});
  world.resume();
  ledger.credit(supply);
  assert.equal(ledger.get(42).bases[10][1], 1);
  assert.throws(() => ledger.credit({ ...supply, stationID: 11 }), /TOKEN_COLLISION/);
});

test("genesis uses its frozen first plan even after a restart or population change", () => {
  const world = fixture();
  world.create().genesis(() => [supply]);
  world.create().genesis(() => { throw new Error("A restart must not grant stock again"); });
  assert.equal(world.create().get(42).bases[10][1], 1);
});

test("a fresh pilot grants an issued fit plus two complete local spares per identity", () => {
  const world = fixture();
  let complete = false;
  const ledger = { deployments: world.create(), isGenesisComplete: () => complete,
    markGenesisComplete: () => { complete = true; }, getStock: () => null };
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const firstFit = [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 },
    { typeID: 3, quantity: 100 }, { typeID: 4, quantity: 1 }, { typeID: 5, quantity: 2 }];
  const secondFit = [{ typeID: 1, quantity: 1 }, { typeID: 6, quantity: 2 },
    { typeID: 7, quantity: 40 }, { typeID: 8, quantity: 1 }];
  const actor = (id, fitItems) => ({ actorID: id, corporationID: 42, homeStationID: 10,
    shipTypeID: 1, doctrineID: id, fitItems });
  const actors = { first: actor("first", firstFit), second: actor("second", secondFit) };
  const create = () => createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: pilot => ({ items: pilot.fitItems }), getReserveDepth: () => 2,
    getSkillTier: () => "", markActorDirty: () => {} });
  create().initialize({ actors }, 100);
  assert.equal(actors.first.stockDrawn, true);
  assert.equal(actors.second.stockDrawn, true);
  assert.deepEqual(ledger.deployments.get(42).bases[10], {
    1: 4, 2: 6, 3: 200, 4: 2, 5: 4, 6: 4, 7: 80, 8: 2,
  });
  for (const pilot of Object.values(actors)) {
    const grant = ledger.deployments.getIssue(42, `pilot-genesis:${pilot.actorID}`);
    assert.equal(grant.actorID, pilot.actorID);
    assert.deepEqual(grant.items, pilot.fitItems.map(item => ({ ...item, quantity: item.quantity * 3 })));
  }
  ledger.deployments = world.create();
  create().initialize({ actors }, 200);
  assert.equal(ledger.deployments.get(42).receipts.filter(row => row.kind === "genesis").length, 2);
  for (let loss = 0; loss < 2; loss++) {
    create().lose(actors.first, 300 + loss);
    assert.equal(create().draw(actors.first, 1, { nowMs: 400 + loss }), "drawn");
  }
  create().lose(actors.first, 500);
  assert.equal(create().draw(actors.first, 1, { nowMs: 600 }), "refused");
  assert.equal(ledger.deployments.get(42).bases[10][2], 0);
});

test("an interrupted private growth grant restores pilot flags and retries one complete issue", () => {
  const rows = new Map(); let failCommit = true;
  const create = () => createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, value) => {
      if (failCommit && key === "/deploymentsByCorporationID/42") return false;
      rows.set(key, structuredClone(value)); return true;
    }, now: () => 100,
  });
  const ledger = { deployments: create(), isGenesisComplete: () => true,
    markGenesisComplete: () => {} };
  const actor = { actorID: "pilot", corporationID: 42, homeStationID: 10,
    shipTypeID: 1, doctrineID: "test", stockGrantEligible: true };
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const supplyRuntime = () => createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: () => ({ items }), getReserveDepth: () => 2,
    getSkillTier: () => "", markActorDirty: () => {} });
  assert.throws(() => supplyRuntime().initialize({ actors: { pilot: actor } }, 100), /WRITE_FAILED/);
  assert.equal(actor.stockReservationID, undefined);
  assert.equal(actor.stockDrawn, undefined);
  failCommit = false;
  ledger.deployments = create();
  supplyRuntime().initialize({ actors: { pilot: actor } }, 200);
  assert.equal(actor.stockDrawn, true);
  assert.equal(ledger.deployments.get(42).bases[10][1], 2);
  ledger.deployments = create();
  supplyRuntime().initialize({ actors: { pilot: actor } }, 300);
  assert.equal(ledger.deployments.get(42).bases[10][1], 2);
});

test("a cached private growth grant remains behind its failed durability fence", () => {
  const cache = new Map([["/deploymentGenesis", { grants: [], atMs: 0 }]]);
  let disk = new Map(), failFence = true;
  const clone = value => value == null ? value : structuredClone(value);
  const create = () => createDeploymentStock({
    read: (key, fallback) => clone(cache.get(key) || fallback),
    write: (key, value) => (cache.set(key, clone(value)), true),
    flush: () => {
      if (failFence) throw Error("disk unavailable");
      disk = new Map([...cache].map(([key, value]) => [key, clone(value)]));
    }, now: () => 100,
  });
  let stock = create();
  const ledger = { deployments: stock, isGenesisComplete: () => true,
    markGenesisComplete: () => {} };
  const actor = { actorID: "cached-growth", corporationID: 42, homeStationID: 10,
    shipTypeID: 1, doctrineID: "test", stockGrantEligible: true };
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const supplyRuntime = () => createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: () => ({ items: [{ typeID: 1, quantity: 1 }] }), getReserveDepth: () => 2,
    getSkillTier: () => "", markActorDirty: () => {} });
  assert.throws(() => supplyRuntime().initialize({ actors: { [actor.actorID]: actor } }, 100), /disk unavailable/);
  assert.equal(actor.stockReservationID, undefined);
  assert.equal(disk.has("/deploymentsByCorporationID/42"), false);
  assert.equal(stock.getIssue(42, `pilot-genesis:${actor.actorID}`).status, "credited",
    "the failed flush left a cached but unfenced grant");
  assert.throws(() => supplyRuntime().initialize({ actors: { [actor.actorID]: actor } }, 200), /disk unavailable/);
  failFence = false;
  assert.doesNotThrow(() => supplyRuntime().initialize({ actors: { [actor.actorID]: actor } }, 300));
  assert.equal(actor.stockDrawn, true);
  assert.equal(disk.get("/deploymentsByCorporationID/42").bases[10][1], 2);
  cache.clear(); for (const [key, value] of disk) cache.set(key, clone(value));
  stock = create(); ledger.deployments = stock;
  assert.doesNotThrow(() => supplyRuntime().initialize({ actors: { [actor.actorID]: actor } }, 400));
  assert.equal(stock.get(42).receipts.filter(row => row.kind === "genesis").length, 1);
});

test("rearming spends only missing ammunition once and cannot borrow from another base", () => {
  const world = fixture();
  let ledger = world.create();
  ledger.credit(supply);
  ledger.reserve(fit);
  ledger.issue(fit);
  const recovery = { ...fit, snapshotID: "after-fight-1", remainingItems: [items[0], items[1], { typeID: 3, quantity: 40 }] };
  assert.equal(ledger.rearm(recovery).success, false);
  ledger.credit({ ...supply, token: "ammo-elsewhere", stationID: 11, items: [{ typeID: 3, quantity: 60 }] });
  assert.equal(ledger.rearm(recovery).success, false);
  ledger.credit({ ...supply, token: "ammo-local", items: [{ typeID: 3, quantity: 60 }] });
  assert.equal(ledger.rearm(recovery).success, true);
  ledger = world.create();
  assert.equal(ledger.rearm(recovery).replayed, true);
  assert.equal(ledger.get(42).bases[10][3], 0);
  assert.equal(ledger.get(42).hulls[1].issued, 1);
});

test("survivors keep damage while repair or ammunition is unavailable", () => {
  const stock = fixture().create();
  stock.credit(supply);
  stock.reserve(fit);
  stock.issue(fit);
  const actor = { actorID: fit.actorID, corporationID: 42, homeStationID: 10,
    homeStationCorporationID: 42, shipTypeID: 1, stockReservationID: fit.token,
    shipCondition: { damage: 0.2, armorDamage: 0.5 },
    shipEquipment: { snapshotID: "fight", modules: Array.from({ length: 3 }, () => ({ typeID: 2, moduleState: {} })), charges: [] },
  };
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const recovery = createDeploymentSupply({ getLedger: () => ({ deployments: stock }),
    resolveFit: () => null, markActorDirty: () => {}, requestSupply: () => {},
  });
  assert.equal(recovery.recover(actor, 11, 100), false);
  assert.equal(recovery.recover(actor, 10, 100), false);
  assert.equal(recovery.recover(actor, 10, 300_100), false);
  assert.equal(actor.shipCondition.damage, 0.2);
  stock.credit({ ...supply, token: "rearm", items: [{ typeID: 3, quantity: 100 }] });
  assert.equal(recovery.recover(actor, 10, 300_100), true);
  assert.equal(actor.actorID, fit.actorID);
  assert.equal(actor.shipCondition, null);
  assert.equal(stock.get(42).hulls[1].issued, 1);
});

test("destroyed drones cannot be relaunched or restored by cleanup", () => {
  const condition = require("../src/space/npc/ambientTraffic/livingDeploymentCondition");
  const actor = { droneBay: [{ typeID: 5, quantity: 2 }], liveDroneEntityIDs: [101, 102] };
  condition.recordLaunchedDrones(actor, () => ({ typeID: 5 }));
  condition.reconcileDrones(actor, id => id === 101 ? { typeID: 5 } : null);
  condition.reconcileDrones(actor, id => id === 101 ? { typeID: 5 } : null);
  assert.equal(condition.droneBay(actor)[0].quantity, 1);
  condition.reconcileDrones(actor, () => null);
  assert.equal(condition.droneBay(actor)[0].quantity, 0);
});

test("migration keeps an exhausted reserve exhausted and resizing cannot grant replacements", () => {
  const stock = fixture().create();
  const ledger = { deployments: stock, isGenesisComplete: () => true,
    getStock: () => ({ onHand: 0, issued: 1 }), markGenesisComplete: () => {},
  };
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const supplyRuntime = createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: () => ({ items }), getReserveDepth: () => 50,
    getSkillTier: () => "", markActorDirty: () => {},
  });
  const pilot = id => ({ actorID: id, corporationID: 42, homeStationID: 10, shipTypeID: 1, doctrineID: "test" });
  const existing = { ...pilot("existing"), stockDrawn: true };
  const grounded = { ...pilot("grounded"), stockDrawn: false };
  supplyRuntime.initialize({ actors: { existing, grounded } }, 100);
  assert.equal(existing.stockDrawn, false, "an old flag without a custody token cannot issue a new ship");
  assert.equal(grounded.stockDrawn, false);
  assert.equal(stock.get(42).bases[10]?.[1] || 0, 0);
  const newcomer = pilot("newcomer");
  supplyRuntime.initialize({ actors: { existing, grounded, newcomer } }, 200);
  assert.equal(newcomer.stockDrawn, false);
  assert.equal(stock.get(42).hulls[1]?.issued || 0, 0);
});

test("only marked population growth receives a grant after existing-world migration", () => {
  const world = fixture();
  world.create().genesis(() => []);
  let stock = world.create();
  const ledger = { deployments: stock, isGenesisComplete: () => true,
    getStock: () => null, markGenesisComplete: () => {} };
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const supply = () => createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: () => ({ items }), getReserveDepth: () => 2,
    getSkillTier: () => "", markActorDirty: () => {} });
  const actor = (id, eligible) => ({ actorID: id, corporationID: 42, homeStationID: 10,
    shipTypeID: 1, doctrineID: "test", stockGrantEligible: eligible });
  const growth = actor("growth", true), replacement = actor("retirement-replacement", false);
  supply().initialize({ actors: { growth } }, 100);
  assert.equal(stock.get(42).bases[10][1], 2);
  assert.equal(stock.getIssue(42, "pilot-genesis:growth").actorID, "growth");
  stock = world.create(); ledger.deployments = stock;
  supply().initialize({ actors: { growth } }, 200);
  assert.equal(stock.get(42).bases[10][1], 2);
  supply().initialize({ actors: { growth, replacement } }, 300);
  assert.equal(replacement.stockDrawn, true);
  assert.equal(stock.get(42).bases[10][1], 1);
  assert.equal(stock.getIssue(42, "pilot-genesis:retirement-replacement"), null);
});

test("a private growth grant replays its original manifest after fit, base and depth change", () => {
  const world = fixture();
  let stock = world.create(), depth = 2;
  const ledger = { deployments: stock, isGenesisComplete: () => true,
    markGenesisComplete: () => {} };
  const original = [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 }];
  const fallback = [{ typeID: 9, quantity: 1 }, { typeID: 10, quantity: 2 }];
  const actor = { actorID: "growth-replay", corporationID: 42, homeStationID: 10,
    shipTypeID: 1, doctrineID: "original", fitItems: original, stockGrantEligible: true };
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const create = () => createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: pilot => ({ items: pilot.fitItems }), getReserveDepth: () => depth,
    getSkillTier: () => "", markActorDirty: () => {} });
  create().initialize({ actors: { [actor.actorID]: actor } }, 100);
  const grant = stock.getIssue(42, `pilot-genesis:${actor.actorID}`);
  assert.deepEqual(grant.items, original.map(item => ({ ...item, quantity: item.quantity * 3 })));
  create().lose(actor, 150);
  stock.credit({ corporationID: 42, stationID: 20, token: "paid-fallback",
    items: fallback });
  Object.assign(actor, { homeStationID: 20, shipTypeID: 9, doctrineID: "fallback", fitItems: fallback });
  assert.equal(create().draw(actor, 9, { stationID: 20, nowMs: 160 }), "drawn");
  stock = world.create(); ledger.deployments = stock; depth = 3;
  assert.doesNotThrow(() => create().initialize({ actors: { [actor.actorID]: actor } }, 200));
  assert.deepEqual(stock.getIssue(42, `pilot-genesis:${actor.actorID}`), grant);
  assert.equal(stock.get(42).bases[10][1], 2);
  assert.equal(stock.get(42).bases[20][9], 0);
  assert.equal(create().canDepart([actor]), true);
  actor.fitItems = original;
  assert.equal(create().canDepart([actor]), false, "current issued fit still controls departure");
});

test("a private growth grant replays when only reserve depth changes", () => {
  const world = fixture();
  let stock = world.create(), depth = 2;
  const ledger = { deployments: stock, isGenesisComplete: () => true,
    markGenesisComplete: () => {} };
  const actor = { actorID: "depth-only", corporationID: 42, homeStationID: 10,
    shipTypeID: 1, doctrineID: "test", stockGrantEligible: true };
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const create = () => createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: () => ({ items }), getReserveDepth: () => depth,
    getSkillTier: () => "", markActorDirty: () => {} });
  create().initialize({ actors: { [actor.actorID]: actor } }, 100);
  depth = 3; stock = world.create(); ledger.deployments = stock;
  assert.doesNotThrow(() => create().initialize({ actors: { [actor.actorID]: actor } }, 200));
  assert.equal(stock.get(42).bases[10][1], 2);
  assert.equal(stock.get(42).receipts.filter(row => row.kind === "genesis").length, 1);
});

test("startup does not reissue a confirmed-lost retiring actor from spare stock", () => {
  const stock = fixture().create();
  stock.credit(supply);
  const ledger = { deployments: stock, isGenesisComplete: () => true,
    getStock: () => ({ onHand: 1, issued: 0 }), markGenesisComplete: () => {},
  };
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const supplyRuntime = createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: () => ({ items }), getReserveDepth: () => 50,
    getSkillTier: () => "", markActorDirty: () => {},
  });
  const retiring = { actorID: "retiring", corporationID: 42, homeStationID: 10,
    shipTypeID: 1, doctrineID: "test", stockDrawn: false,
    retirementOperationID: "allocation-retirement:2:400:flight-1",
  };
  supplyRuntime.initialize({ actors: { retiring } }, 100);
  assert.equal(retiring.stockReservationID, undefined);
  assert.equal(retiring.stockDrawn, false);
  assert.equal(stock.get(42).bases[10][1], 1,
    "the spare remains available to the later replacement identity");
});

test("startup preserves pending ice destruction tokens and reserves until the fence clears", () => {
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  for (const retainOriginalToken of [false, true]) {
    const world = fixture();
    const stock = world.create();
    const ledger = { deployments: stock, isGenesisComplete: () => true,
      getStock: () => null, markGenesisComplete: () => {} };
    const create = () => createDeploymentSupply({ getLedger: () => ledger,
      resolveFit: () => ({ items }), getReserveDepth: () => 2,
      getSkillTier: () => "", markActorDirty: () => {} });
    const actor = { actorID: "ice-pilot", corporationID: 42, homeStationID: 10,
      shipTypeID: 1, doctrineID: "test", stockGrantEligible: true };
    const state = { actors: { [actor.actorID]: actor } };
    create().initialize(state, 100);
    const oldToken = actor.stockReservationID;
    assert.equal(stock.get(42).bases[10][1], 2);
    assert.equal(stock.lose({ corporationID: 42, token: oldToken, actorID: actor.actorID,
      operationID: "ice-loss-original", nowMs: 150 }).success, true);
    Object.assign(actor, { pendingIceDestruction: "ice-loss-original", stockGeneration: 1,
      stockReservationID: retainOriginalToken ? oldToken : null, stockDrawn: false,
      awaitingStockShipTypeID: 1 });
    const beforeActor = structuredClone(actor), beforeStock = stock.get(42);
    // Reconstruct the supply service and persisted ledger, not just one call.
    ledger.deployments = world.create();
    const result = create().initialize(state, 200);
    assert.equal(result.granted, 0);
    assert.equal(result.issued, 0);
    assert.deepEqual(actor, beforeActor);
    assert.deepEqual(ledger.deployments.get(42), beforeStock);
    assert.equal(ledger.deployments.get(42).receipts.filter(row => row.kind === "genesis").length, 1);

    if (!retainOriginalToken) {
      delete actor.pendingIceDestruction;
      assert.equal(create().initialize(state, 300).issued, 1);
      const legitimateToken = actor.stockReservationID;
      assert.notEqual(legitimateToken, oldToken);
      assert.equal(ledger.deployments.get(42).bases[10][1], 1);
      const issuedStock = ledger.deployments.get(42);
      const issuedActor = structuredClone(actor);
      // An existing current replacement token is not cleared or issued twice.
      create().initialize(state, 400);
      assert.deepEqual(actor, issuedActor);
      assert.deepEqual(ledger.deployments.get(42), issuedStock);
      actor.pendingIceDestruction = "ice-loss-original";
      const fencedReplacement = structuredClone(actor);
      create().initialize(state, 500);
      assert.deepEqual(actor, fencedReplacement, "an older loss fence never discards the different current fit");
      assert.deepEqual(ledger.deployments.get(42), issuedStock);
    }
  }
});

test("a pending ice destruction defers a missing growth grant without inventing stock", () => {
  const stock = fixture().create();
  stock.credit(supply);
  const ledger = { deployments: stock, isGenesisComplete: () => true,
    getStock: () => null, markGenesisComplete: () => {} };
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const runtime = createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: () => ({ items }), getReserveDepth: () => 2,
    getSkillTier: () => "", markActorDirty: () => {} });
  const actor = { actorID: "pending-growth", corporationID: 42, homeStationID: 10,
    shipTypeID: 1, doctrineID: "test", stockGrantEligible: true,
    pendingIceDestruction: "old-loss", stockReservationID: null, stockDrawn: false };
  const before = stock.get(42);
  const result = runtime.initialize({ actors: { [actor.actorID]: actor } }, 100);
  assert.equal(result.granted, 0);
  assert.equal(result.issued, 0);
  assert.equal(stock.getIssue(42, "pilot-genesis:pending-growth"), null);
  assert.deepEqual(stock.get(42), before);
  assert.equal(actor.stockReservationID, null);
});

test("an issued reservation cannot authorize another hull or different fittings", () => {
  const stock = fixture().create();
  stock.credit(supply);
  stock.reserve(fit);
  stock.issue(fit);
  let resolved = { items };
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const supplyRuntime = createDeploymentSupply({ getLedger: () => ({ deployments: stock }), resolveFit: () => resolved });
  const actor = { actorID: fit.actorID, corporationID: 42, shipTypeID: 1, stockDrawn: true, stockReservationID: fit.token };
  assert.equal(supplyRuntime.canDepart([actor]), true);
  assert.equal(supplyRuntime.canDepart([{ ...actor, shipTypeID: 2 }]), false);
  resolved = { items: [items[0], items[1]] };
  assert.equal(supplyRuntime.canDepart([actor]), false);
});

test("replacement settlement can retry after its demand marker was not saved", () => {
  const stock = fixture().create();
  const { creditDemand } = require("../src/space/npc/ambientTraffic/livingDeploymentSettlement");
  const demand = { demandID: "replacement", createdAtMs: 1, status: "fulfilled",
    corporationID: 42, stationID: 10, requirements: items,
    fulfilledQuantities: Object.fromEntries(items.map(item => [item.typeID, item.quantity])),
  };
  creditDemand({ deployments: stock }, demand, 100);
  delete demand.stockCreditedAtMs;
  creditDemand({ deployments: stock }, demand, 200);
  assert.equal(stock.get(42).bases[10][1], 1);
  assert.equal(stock.get(42).bases[10][3], 100);
});

test("a cached receipt retries a failed durability fence before reporting success", () => {
  const rows = new Map();
  let flushes = 0;
  const stock = createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
    flush: () => { if (++flushes === 1) throw new Error("disk unavailable"); },
  });
  assert.throws(() => stock.credit(supply), /disk unavailable/);
  assert.equal(stock.credit(supply).replayed, true);
  assert.equal(flushes, 2);
  assert.equal(stock.get(42).bases[10][1], 1);
});

test("a legacy employer safely returns cargo without changing the original issued fit or hull counters", () => {
  const world = fixture();
  let stock = world.create();
  stock.credit(supply); stock.reserve(fit); stock.issue(fit);
  const original = structuredClone(stock.getIssue(42, fit.token));
  const hulls = structuredClone(stock.get(42).hulls);
  const returning = { corporationID: 42, issueToken: fit.token, actorID: fit.actorID, shipTypeID: 1,
    entityID: 9001, projectionID: "boot-one", operationID: "return-one", stationID: 20,
    cargo: [{ typeID: 100, quantity: 125 }], nowMs: 200 };
  assert.equal(stock.safeReturnIssuedFit(returning).success, true);
  stock = world.create();
  assert.equal(stock.safeReturnIssuedFit(returning).replayed, true);
  const returned = stock.getIssue(42, fit.token);
  assert.equal(returned.status, "issued"); assert.deepEqual(returned.items, original.items);
  assert.equal(returned.actorID, original.actorID); assert.equal(returned.heldStationID, 20);
  assert.deepEqual(stock.get(42).hulls, hulls); assert.equal(stock.get(42).issues[fit.actorID], fit.token);
  assert.equal(stock.get(42).bases[20][100], 125); assert.equal(stock.get(42).bases[20][1] || 0, 0);
  assert.throws(() => stock.safeReturnIssuedFit({ ...returning, cargo: [{ typeID: 100, quantity: 126 }] }),
    /SAFE_RETURN_RECEIPT_COLLISION/);
  assert.equal(stock.get(42).bases[20][100], 125);
  assert.equal(stock.safeReturnIssuedFit({ ...returning, operationID: "return-two", projectionID: "boot-two",
    cargo: [{ typeID: 100, quantity: 50 }] }).success, true);
  assert.equal(stock.get(42).bases[20][100], 175); assert.deepEqual(stock.get(42).hulls, hulls);
  assert.equal(stock.safeReturnIssuedFit(returning).replayed, true);
  assert.equal(stock.get(42).bases[20][100], 175, "the older return stays credited after a newer return");
  assert.throws(() => stock.safeReturnIssuedFit({ ...returning, cargo: [{ typeID: 100, quantity: 126 }] }),
    /SAFE_RETURN_RECEIPT_COLLISION/);
});

test("faction return credit proofs survive interleaving and a reconstructed ledger", () => {
  const rows = new Map();
  const ports = { read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
    remove: key => { rows.delete(key); return true; }, flush() {}, authorize: () => true };
  const create = () => require("../src/space/npc/ambientTraffic/livingFactionResources").createFactionResources(ports);
  let resources = create();
  const employer = require("../src/services/corporation/empireEmployers").EMPLOYERS[0];
  const issued = { ...fit, corporationID: employer.corporationID };
  resources.credit({ ...supply, corporationID: employer.corporationID });
  resources.reserve(issued); resources.issue(issued);
  const a = { corporationID: employer.corporationID, issueToken: fit.token, actorID: fit.actorID,
    shipTypeID: 1, operationID: "return-a", entityID: 9001, projectionID: "a", stationID: 20,
    cargo: [{ typeID: 100, quantity: 125 }] };
  const b = { ...a, operationID: "return-b", projectionID: "b", cargo: [{ typeID: 100, quantity: 50 }] };
  assert.equal(resources.safeReturnIssuedFit(a).success, true);
  assert.equal(resources.safeReturnIssuedFit(b).success, true);
  resources = create();
  assert.equal(resources.safeReturnIssuedFit(a).replayed, true);
  assert.equal(resources.safeReturnIssuedFit(b).replayed, true);
  assert.equal(resources.available(employer.factionID, 100, 20), 175);
  assert.equal(resources.getOperation(employer.corporationID, fit.token).safeReturn.operationID, b.operationID);
  assert.throws(() => resources.safeReturnIssuedFit({ ...a, otherCargo: [{ typeID: 100, quantity: 500 }] }),
    /SAFE_RETURN_RECEIPT_COLLISION/);
  assert.equal(resources.available(employer.factionID, 100, 20), 175);
});

test("a legacy safe-return retry fences its cached cargo receipt after an interrupted flush", () => {
  const rows = new Map();
  let fail = false, fences = 0;
  const stock = createDeploymentStock({ read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
    flush: () => { fences++; if (fail) { fail = false; throw Error("INTERRUPTED_RETURN_FENCE"); } } });
  stock.credit(supply); stock.reserve(fit); stock.issue(fit);
  const returning = { corporationID: 42, issueToken: fit.token, actorID: fit.actorID, shipTypeID: 1,
    operationID: "interrupted-return", entityID: 9001, stationID: 20, cargo: [{ typeID: 100, quantity: 125 }] };
  fail = true;
  assert.throws(() => stock.safeReturnIssuedFit(returning), /INTERRUPTED_RETURN_FENCE/);
  const beforeRetry = fences;
  assert.equal(stock.safeReturnIssuedFit(returning).replayed, true);
  assert.equal(fences, beforeRetry + 1); assert.equal(stock.get(42).bases[20][100], 125);
  assert.equal(stock.get(42).hulls[1].issued, 1); assert.equal(stock.get(42).hulls[1].lost, 0);
});

test("a legacy pilot returns the original faction freight portion without duplicating its cargo", () => {
  const rows = new Map();
  const ports = { read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
    remove: key => { rows.delete(key); return true; }, flush() {}, authorize: () => true };
  const resources = require("../src/space/npc/ambientTraffic/livingFactionResources").createFactionResources(ports);
  const faction = require("../src/space/npc/ambientTraffic/livingFactionDeployment")
    .createFactionDeployment(resources, { stations: () => [] });
  const stock = createDeploymentStock({ ...ports, faction });
  const employer = require("../src/services/corporation/empireEmployers").EMPLOYERS[0];
  stock.credit(supply); stock.reserve(fit); stock.issue(fit);
  const original = { corporationID: employer.corporationID, stationID: 10, destinationStationID: 30,
    token: "original-faction-freight", items: [{ typeID: 100, quantity: 125 }] };
  resources.credit({ ...original, token: "original-freight-stock" }); resources.transfer(original);
  const returning = { corporationID: 42, issueToken: fit.token, actorID: fit.actorID, shipTypeID: 1,
    operationID: "legacy-carrier-return", entityID: 9001, stationID: 20,
    cargo: [{ typeID: 100, quantity: 63 }, { typeID: 101, quantity: 25 }], otherCargo: [{ typeID: 101, quantity: 25 }],
    freight: { ...original, originalItems: original.items, factionLogistics: true,
      portionID: "original-faction-freight:legacy-pilot", items: [{ typeID: 100, quantity: 63 }] } };
  assert.equal(stock.safeReturnIssuedFit(returning).success, true);
  assert.equal(stock.safeReturnIssuedFit(returning).replayed, true);
  assert.equal(resources.available(employer.factionID, 100, 20), 63);
  assert.equal(stock.get(42).bases[20][100] || 0, 0); assert.equal(stock.get(42).bases[20][101], 25);
  const debit = resources.getOperation(employer.corporationID, original.token);
  assert.equal(debit.status, "in-transit"); assert.deepEqual(debit.items, original.items);
  const portions = Object.values(debit.transferPortions);
  assert.equal(portions.length, 1); assert.equal(portions[0].status, "safe-returned");
  assert.equal(portions[0].holdUntilMs, undefined); assert.equal(stock.get(42).hulls[1].issued, 1);
});

test("a batch writes each corporation once and fences once, however many operations it runs", () => {
  const rows = new Map();
  const writes = [];
  let flushes = 0;
  const stock = createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { writes.push(key); rows.set(key, structuredClone(row)); return true; },
    flush: () => { flushes += 1; },
    now: () => 100,
  });
  stock.batch(() => {
    for (let index = 0; index < 25; index += 1) {
      const corporationID = 42 + (index % 2);
      const token = `pilot-${index}-ship-1`;
      stock.credit({ ...supply, corporationID, token: `delivery-${index}` });
      stock.reserve({ ...fit, corporationID, token, actorID: `pilot-${index}` });
      stock.issue({ corporationID, token });
    }
  });
  assert.deepEqual(writes.sort(), [
    "/deploymentsByCorporationID/42",
    "/deploymentsByCorporationID/43",
  ]);
  assert.equal(flushes, 1);
  // The 25 hulls really are issued, not merely written cheaply.
  assert.equal(stock.get(42).hulls[1].issued, 13);
  assert.equal(stock.get(43).hulls[1].issued, 12);
});

test("a batch that throws leaves the ledger exactly as it found it", () => {
  const rows = new Map();
  let flushes = 0;
  const stock = createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
    flush: () => { flushes += 1; },
    now: () => 100,
  });
  stock.credit(supply);
  const before = structuredClone(stock.get(42));
  flushes = 0;
  assert.throws(() => stock.batch(() => {
    stock.credit({ ...supply, token: "delivery-2" });
    throw new Error("world build abandoned");
  }), /world build abandoned/);
  assert.deepEqual(stock.get(42), before);
  assert.equal(flushes, 0);
});

test("custody taken inside a batch is visible before the batch commits", () => {
  const rows = new Map();
  const stock = createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
    now: () => 100,
  });
  stock.batch(() => {
    stock.credit(supply);
    // reserve and issue are two operations against a row that is not on disk yet.
    assert.equal(stock.reserve(fit).success, true);
    assert.equal(stock.issue(fit).success, true);
    assert.equal(stock.getIssue(42, fit.token).status, "issued");
    assert.equal(rows.size, 0, "nothing may reach the store until the batch commits");
  });
  assert.equal(stock.getIssue(42, fit.token).status, "issued");
  assert.equal(stock.get(42).issues["pilot-1"], fit.token);
});

test("an issue the ledger already settled as lost describes as a confirmed loss and is not returned", () => {
  const rows = new Map();
  const stock = createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
    now: () => 100,
  });
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const deployments = createDeploymentSupply({ getLedger: () => ({ deployments: stock }),
    resolveFit: () => ({ items }), getReserveDepth: () => 2, getSkillTier: () => "", markActorDirty: () => {} });
  stock.credit(supply);
  assert.equal(stock.reserve(fit).success, true);
  assert.equal(stock.issue(fit).success, true);
  const actor = { actorID: "pilot-1", corporationID: 42, shipTypeID: 1, stockReservationID: fit.token };
  assert.equal(deployments.describeReturn(actor).status, "issued");

  // The loss reaches the ledger; the process stops before the actor or retirement is saved.
  assert.equal(stock.lose({ corporationID: 42, token: fit.token, actorID: "pilot-1", operationID: "retirement-1" }).success, true);
  const described = deployments.describeReturn(actor);
  assert.equal(described.success, true);
  assert.equal(described.status, "confirmed_lost");
  assert.deepEqual(described.survivingItems, []);
  assert.deepEqual(described.missingItems, items.map(item => ({ ...item })).sort((a, b) => a.typeID - b.typeID));
  assert.equal(described.receipt.operationID, "retirement-1");

  const before = structuredClone(stock.get(42));
  const returned = deployments.returnHeldFit(actor, { operationID: "retirement-1" }, 200);
  assert.equal(returned.status, "confirmed_lost");
  assert.deepEqual(stock.get(42), before, "nothing is credited back for a lost ship");
});
