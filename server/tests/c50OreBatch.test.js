"use strict";

// C50b: AI miners and a player corporation's miners outside an operation never wait for a save;
// everybody else mines as before. Counts and amounts, never a clock.
//
// Rows 1 and 2 are red on the code before this change (every delivery there asks for four waiting saves, a new hold
// for one more). Crash rows: c50OreBatchCrash.test.js.

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/c50OreBatch");

// Each row has its own ship and rock ids: the journal and the custody ledger are shared.
let nextBase = 1;
const ids = () => { const base = 9_500_000 + nextBase++ * 1000; return { ship: n => base + n, rock: n => base + 500 + n }; };

function fleet(scene, id, count, options) {
  return Array.from({ length: count }, (_, n) => {
    scene.addRock(id.rock(n));
    return { ship: h.buildMiner(id.ship(n), options), rockID: id.rock(n) };
  });
}

const deliver = (scene, miners, cycle, options) => h.countSaves(() => miners.map(miner =>
  h.mine(scene, miner.ship, miner.rockID, cycle, options)));

function assertOre(scene, miners, units) {
  for (const miner of miners) {
    assert.equal(h.held(miner.ship.itemID), units, `hold of ${miner.ship.itemID}`);
    assert.equal(h.rockLeft(scene, miner.rockID), h.ORIGINAL - units, `rock ${miner.rockID}`);
  }
}

function fleetRow(kind, count) {
  const id = ids();
  const scene = h.buildScene();
  const miners = fleet(scene, id, count, { kind });
  assert.equal(h.store.flushTableSync("miningRuntimeState").success, true);
  for (const cycle of [1, 2]) {
    const run = deliver(scene, miners, cycle);
    assert.ok(run.value.every(result => result.success), JSON.stringify(run.value.find(r => !r.success)));
    assert.deepEqual(run.calls, [], `${kind} cycle ${cycle}: ${run.calls.length} waiting saves`);
    assert.equal(run.waits, 0, `${kind} cycle ${cycle}: waits on the save worker`);
    assertOre(scene, miners, cycle * 1000);
  }
}

test("row 1: 126 AI miners deliver in one tick without one waiting save", { skip }, () => {
  fleetRow("livingUniverse", 126);
});

test("row 2: 126 idle corporation miners deliver in one tick without one waiting save", { skip }, () => {
  fleetRow("player_corp_idle", 126);
});

test("row 2b: the other AI kinds wait for nothing either", { skip }, () => {
  for (const kind of ["allianceAi", "liveEvent", "startup_industrial_crew"]) fleetRow(kind, 3);
});

// A site places its own rocks: no mining row is saved for them, the hold row still is.
test("row 2c: AI miners on the rocks of a site wait for nothing either", { skip }, () => {
  const id = ids();
  const scene = h.buildScene();
  const miners = fleet(scene, id, 3, {});
  for (const miner of miners) Object.assign(scene.getEntityByID(miner.rockID),
    { dungeonMaterializedSiteContent: true, dungeonSiteInstanceID: 7, miningOriginalQuantity: h.ORIGINAL });
  for (const cycle of [1, 2]) {
    const run = deliver(scene, miners, cycle);
    assert.ok(run.value.every(result => result.success), JSON.stringify(run.value));
    assert.deepEqual(run.calls, [], `cycle ${cycle}: ${run.calls.join(", ")}`);
    assert.equal(run.waits, 0);
    assertOre(scene, miners, cycle * 1000);
  }
});

test("row 3: every other miner asks for the same waiting saves as before", { skip }, () => {
  const exact = {
    "hired crew": { kind: "industrial_hireling" },
    "op of the player's corporation": { kind: "player_corp_op" },
    "unknown kind": { kind: "somethingNew" },
    "no kind": { kind: null },
    "saved AI hull": { kind: "livingUniverse", transient: false },
  };
  for (const [name, options] of Object.entries(exact)) {
    const id = ids();
    const scene = h.buildScene();
    const miners = fleet(scene, id, 1, options);
    // A new hold saves its cargo id; then journal, rock, hold and journal again.
    for (const [cycle, saves] of [[1, 5], [2, 4]]) {
      const run = deliver(scene, miners, cycle);
      assert.equal(run.value[0].success, true, `${name}: ${JSON.stringify(run.value[0])}`);
      assert.equal(run.calls.length, saves, `${name} cycle ${cycle}: ${run.calls.join(", ")}`);
      assertOre(scene, miners, cycle * 1000);
    }
  }
});

test("row 3 (player): a player's extraction asks for the same three waiting saves", { skip }, t => {
  const playerCargo = require("../src/services/mining/playerMiningCargo");
  const originalApply = playerCargo.apply;
  playerCargo.apply = () => ({ success: true, data: { changes: [] } });
  t.after(() => { playerCargo.apply = originalApply; });
  const id = ids();
  const scene = h.buildScene([id.rock(0)]);
  assert.equal(h.store.flushTableSync("miningRuntimeState").success, true);
  // The journal of the intent, the rock, the journal of the receipt.
  const run = h.countSaves(() => h.commits.extractPlayer({ scene, entity: { itemID: id.ship(9), transient: false },
    target: { itemID: id.rock(0) }, state: h.miningState.getMineableState(scene, id.rock(0)), moduleID: 1,
    cycleMs: h.T0 + 1, transferred: 1000, mined: 1000, wasted: 0,
    player: { characterID: h.OWNER, flagID: 5 } }));
  assert.equal(run.value.success, true, JSON.stringify(run.value));
  assert.equal(run.calls.length, 3, run.calls.join(", "));
});

test("row 3 (paid op): a paid op laser of the player's corporation is saved the exact way", { skip }, () => {
  const id = ids();
  const scene = h.buildScene([id.rock(0)]);
  const shipID = id.ship(0), moduleID = shipID * 10 + 1, opID = "98000001-7001";
  const ship = h.buildMiner(shipID, { kind: "player_corp_op", issued: { opID, characterID: h.OWNER, itemID: 1_990_101,
    moduleBindings: [{ itemID: 9_400_103, projectionID: moduleID, typeID: h.MODULE_TYPE, flagID: h.MODULE_FLAG }] } });
  const admission = h.commits.admitPaidCorpMining({ entity: ship, moduleID, systemID: h.SYSTEM, targetID: id.rock(0),
    now: h.T0, durationMs: h.DURATION, capacitorBefore: 200, chargeGJ: 15 });
  assert.equal(admission.success, true, JSON.stringify(admission));
  const run = h.countSaves(() => h.mine(scene, ship, id.rock(0), 1, { paid: admission.data }));
  assert.equal(run.value.success, true, JSON.stringify(run.value));
  assert.ok(run.calls.some(call => call.endsWith(":mining.cargoCommitNpc")), run.calls.join(", "));
  assert.ok(run.calls.some(call => call.endsWith(":mining.cargoDepletion")), run.calls.join(", "));
  assert.equal(h.held(shipID), 1000);
  assert.equal(h.rockLeft(scene, id.rock(0)), h.ORIGINAL - 1000);
});

test("row 3b: the switch EVEJS_NPC_ORE_BATCH=0 is the old way", { skip }, t => {
  process.env.EVEJS_NPC_ORE_BATCH = "0";
  t.after(() => { delete process.env.EVEJS_NPC_ORE_BATCH; });
  const id = ids();
  const scene = h.buildScene();
  const miners = fleet(scene, id, 1, {});
  assert.equal(deliver(scene, miners, 1).calls.length, 5);
  assert.equal(deliver(scene, miners, 2).calls.length, 4);
});

test("row 3c: which ship is batched", { skip }, () => {
  const { isBatchedOreShip } = require("../src/services/mining/npcOreBatch");
  const ai = { nativeNpc: true, transient: true, operatorKind: "livingUniverse" };
  assert.equal(isBatchedOreShip(ai, {}), true);
  assert.equal(isBatchedOreShip({ ...ai, operatorKind: "player_corp_idle" }), true);
  for (const [name, ship, effect] of [
    ["player", { ...ai, nativeNpc: false }],
    ["saved hull", { ...ai, transient: false }],
    ["paid op laser", ai, { corpPaidMining: { saved: {} } }],
    ["issued corp hull", { ...ai, corpIssuedMiningHull: { opID: "1-1" } }],
    ["op of the player's corporation", { ...ai, operatorKind: "player_corp_op" }],
    ["hired contract", { ...ai, operatorKind: "industrial_hireling" }],
    ["unknown kind", { ...ai, operatorKind: "somethingNew" }],
    ["no kind", { ...ai, operatorKind: null }],
  ]) assert.equal(isBatchedOreShip(ship, effect), false, name);
});

test("row 4: forty cycles with the batch on and off give the same ore, cycles and rocks", { skip }, t => {
  const originalRandom = Math.random;
  t.after(() => { Math.random = originalRandom; delete process.env.EVEJS_NPC_ORE_BATCH; });
  const play = batch => {
    if (batch) delete process.env.EVEJS_NPC_ORE_BATCH; else process.env.EVEJS_NPC_ORE_BATCH = "0";
    let seed = 1;
    Math.random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    const id = ids();
    const scene = h.buildScene();
    // Six miners on four rocks: two rocks are shared, and the small ones run dry on the way.
    for (const [n, size] of [30_000, 90_000, 25_000, 500_000].entries()) scene.addRock(id.rock(n), size);
    const miners = [0, 1, 2, 3, 0, 1].map((rock, n) => ({ ship: h.buildMiner(id.ship(n)), rockID: id.rock(rock) }));
    const log = [];
    let saves = 0;
    for (let cycle = 1; cycle <= 40; cycle += 1) {
      const run = deliver(scene, miners, cycle, { waste: 0.3, crit: 0.2 });
      saves += run.calls.length;
      log.push(run.value.map(result => [result.success, result.stopReason || "",
        result.data?.transferredQuantity || 0, result.data?.wastedQuantity || 0,
        result.data?.criticalHitQuantity || 0]));
    }
    return { saves, log, holds: miners.map(m => h.held(m.ship.itemID)),
      rocks: [0, 1, 2, 3].map(n => h.rockLeft(scene, id.rock(n))),
      lasers: miners.map(m => [...m.ship.activeModuleEffects.values()].map(e => [e.durationMs, e.chargeTypeID])) };
  };
  const off = play(false), on = play(true);
  assert.equal(on.saves, 0);
  assert.ok(off.saves > 200, `the old way waits: ${off.saves}`);
  assert.ok(off.log.some(tick => tick.some(cycle => cycle[1] === "target")), "a rock ran dry");
  assert.ok(off.log.some(tick => tick.some(cycle => cycle[3] > 0)), "some ore was wasted");
  for (const key of ["log", "holds", "rocks", "lasers"]) assert.deepEqual(on[key], off[key], key);
});

test("row 5: one rock for a player and AI, two lasers, and a rock that runs dry: no ore is made or lost", { skip }, t => {
  const playerCargo = require("../src/services/mining/playerMiningCargo");
  const originalApply = playerCargo.apply;
  let playerOre = 0;
  playerCargo.apply = grant => { playerOre += grant.quantity; return { success: true, data: { changes: [] } }; };
  t.after(() => { playerCargo.apply = originalApply; });
  const id = ids();
  const scene = h.buildScene([[id.rock(0), 9_500]]);
  const miner = h.buildMiner(id.ship(0));
  const playerCycle = cycle => h.commits.extractPlayer({ scene, entity: { itemID: id.ship(9), transient: false },
    target: { itemID: id.rock(0) }, state: h.miningState.getMineableState(scene, id.rock(0)), moduleID: 1,
    cycleMs: h.T0 + cycle, transferred: 1000, mined: 1000, wasted: 0,
    player: { characterID: h.OWNER, flagID: 5 } });
  const total = () => h.rockLeft(scene, id.rock(0)) + h.held(miner.itemID) + playerOre;
  for (const cycle of [1, 2, 3]) {
    assert.equal(h.mine(scene, miner, id.rock(0), cycle, { module: 1 }).success, true);
    const player = playerCycle(cycle);
    assert.equal(player.success, true, JSON.stringify(player));
    // The player's commit moves the rock state the same way the cycle does.
    assert.equal(h.miningState.applyMiningDelta(scene, scene.getEntityByID(id.rock(0)), 1000, 0,
      { committedCargoDelta: player.data.committedMiningDelta, nowMs: h.T0 + cycle }).success, true);
    assert.equal(h.mine(scene, miner, id.rock(0), cycle, { module: 2 }).success, true);
    assert.equal(total(), 9_500, `after turn ${cycle}`);
  }
  // 500 left: the first laser takes the rest, the second finds no rock.
  const last = h.mine(scene, miner, id.rock(0), 4, { module: 1 });
  assert.equal(last.data.transferredQuantity, 500);
  const dry = h.mine(scene, miner, id.rock(0), 4, { module: 2 });
  assert.deepEqual([dry.success, dry.stopReason], [false, "target"]);
  assert.equal(h.rockLeft(scene, id.rock(0)), 0);
  assert.equal(total(), 9_500);
});

// One batched miner with one unsaved grant of 1,000 units.
function loaded(t) {
  const id = ids();
  const scene = h.buildScene([id.rock(0)]);
  const ship = h.buildMiner(id.ship(0));
  assert.equal(h.mine(scene, ship, id.rock(0)).success, true);
  assert.equal(h.held(ship.itemID), 1000);
  return { scene, ship, id, item: ship.nativeCargoItems[0] };
}
const outstanding = typeID => h.custody().getLedgerSnapshot().outstandingUnitsByTypeID[typeID] || 0;

test("row 6: pick-up, compression, delivery and wreck right after an unsaved grant move the full amount", { skip }, t => {
  const custody = h.custody();
  { // Pick-up and jetcan take ore out of the hold in memory.
    const { ship, item } = loaded(t);
    assert.equal(custody.debitOre(ship, item, 400), 400);
    assert.equal(h.held(ship.itemID), 600);
    assert.equal(custody.debitOre(ship, ship.nativeCargoItems[0], 600), 600);
    assert.equal(h.held(ship.itemID), 0);
  }
  { // Compression changes the type, unit for unit.
    const { ship, item } = loaded(t);
    const COMPRESSED = 62516;
    const before = [outstanding(h.ORE), outstanding(COMPRESSED)];
    assert.equal(custody.convertOre(ship, item, COMPRESSED, 1000), 1000);
    assert.deepEqual(h.rows(ship.itemID).map(row => [row.typeID, row.quantity]), [[COMPRESSED, 1000]]);
    assert.deepEqual([outstanding(h.ORE), outstanding(COMPRESSED)], [before[0] - 1000, before[1] + 1000]);
  }
  { // Delivery.
    const { ship } = loaded(t);
    const before = outstanding(h.ORE);
    const manifest = custody.sealHold(ship, { nowMs: h.T0, sourceKind: "npc_hold" });
    assert.equal(manifest.totalUnits, 1000);
    assert.equal(h.held(ship.itemID), 0);
    const delivery = custody.recordDelivery(manifest, { nowMs: h.T0, destinationID: 60000004, trigger: "test" });
    assert.equal(delivery.success, true, JSON.stringify(delivery));
    assert.equal(outstanding(h.ORE), before - 1000);
  }
  { // The hull is destroyed: the wreck gets the hold.
    const { ship, id } = loaded(t);
    const wreckID = h.nativeStore.allocateWreckID().data;
    const cargo = h.rows(ship.itemID);
    const moved = h.nativeStore.commitMiningCargoWreckTransfer({ entityID: ship.itemID, transient: true,
      wreck: { wreckID, systemID: h.SYSTEM, typeID: 26468, ownerID: h.OWNER },
      items: cargo.map((row, n) => ({ wreckItemID: wreckID * 10 + n + 1, wreckID, typeID: row.typeID,
        quantity: row.quantity })), cargo });
    assert.equal(moved.success, true, JSON.stringify(moved));
    assert.deepEqual(h.nativeStore.listNativeWreckItemsForWreck(wreckID).map(row => row.quantity), [1000]);
    assert.equal(h.held(ship.itemID), 0);
  }
});

test("row 7: a refused rock debit takes the ore out of the hold again and waits for nothing", { skip }, t => {
  const id = ids();
  const scene = h.buildScene([id.rock(0)]);
  const ship = h.buildMiner(id.ship(0));
  const original = h.store.write;
  let refuse = false;
  h.store.write = function write(table, path, ...rest) {
    if (refuse && table === "miningRuntimeState") return { success: false, errorMsg: "WRITE_REFUSED" };
    return original.call(this, table, path, ...rest);
  };
  t.after(() => { h.store.write = original; });
  const refusedCycle = cycle => {
    refuse = true;
    const run = h.countSaves(() => h.mine(scene, ship, id.rock(0), cycle));
    refuse = false;
    assert.deepEqual([run.value.success, run.value.stopReason], [false, "target"]);
    assert.deepEqual(run.calls, [], `cycle ${cycle}: ${run.calls.join(", ")}`);
  };
  refusedCycle(1); // a new hold: nothing stays behind
  assert.equal(h.held(ship.itemID), 0);
  assert.equal(h.mine(scene, ship, id.rock(0), 2).success, true);
  refusedCycle(3); // a hold with ore: back to what it was
  assert.equal(h.held(ship.itemID), 1000);
  assert.equal(h.rockLeft(scene, id.rock(0)), h.ORIGINAL - 1000);
});

test("row 9: an exact cycle on a ship with unsaved ore saves the hold first, once", { skip }, t => {
  t.after(() => { delete process.env.EVEJS_NPC_ORE_BATCH; });
  const { scene, ship, id } = loaded(t);
  process.env.EVEJS_NPC_ORE_BATCH = "0"; // the one way a ship could change sides
  const first = h.countSaves(() => h.mine(scene, ship, id.rock(0), 2));
  assert.equal(first.value.success, true, JSON.stringify(first.value));
  assert.equal(first.calls.length, 5, first.calls.join(", "));
  assert.match(first.calls[0], /:npcCargo$/, "the hold is saved before the intent");
  const second = h.countSaves(() => h.mine(scene, ship, id.rock(0), 3));
  assert.equal(second.calls.length, 4, second.calls.join(", "));
  assert.equal(h.held(ship.itemID), 3000);
});

const saveCalls = (scene, ship, rockID, cycle) => {
  const run = h.countSaves(() => h.mine(scene, ship, rockID, cycle));
  assert.equal(run.value.success, true, JSON.stringify(run.value));
  return run.calls;
};

test("row 11: after a pick-up, drone ore or compression an exact miner saves its hold first, once", { skip }, () => {
  const custody = h.custody();
  const changes = {
    "a hauler's pick-up": ship => custody.debitOre(ship, ship.nativeCargoItems[0], 400),
    "drone ore": ship => custody.creditOre(ship, h.ORE, 300),
    "compression of a part": ship => custody.convertOre(ship, ship.nativeCargoItems[0], 62516, 400),
  };
  for (const kind of ["player_corp_op", "industrial_hireling"]) {
    for (const [name, change] of Object.entries(changes)) {
      const id = ids();
      const scene = h.buildScene([id.rock(0)]);
      const ship = h.buildMiner(id.ship(0), { kind });
      assert.equal(saveCalls(scene, ship, id.rock(0), 1).length, 5);
      assert.equal(saveCalls(scene, ship, id.rock(0), 2).length, 4);
      assert.ok(change(ship) > 0, `${kind}, ${name}`);
      const after = saveCalls(scene, ship, id.rock(0), 3);
      assert.equal(after.length, 5, `${kind}, ${name}: ${after.join(", ")}`);
      assert.match(after[0], /:npcCargo$/, `${kind}, ${name}: the hold is saved before the intent`);
      assert.equal(saveCalls(scene, ship, id.rock(0), 4).length, 4, `${kind}, ${name}: only once`);
    }
  }
  // A row that is not ore costs nothing.
  const id = ids();
  const scene = h.buildScene([id.rock(0)]);
  const ship = h.buildMiner(id.ship(0), { kind: "industrial_hireling" });
  saveCalls(scene, ship, id.rock(0), 1);
  assert.equal(h.nativeStore.upsertNativeCargo({ cargoID: h.nativeStore.allocateCargoID().data,
    entityID: ship.itemID, ownerID: h.OWNER, moduleID: 0, typeID: 34, quantity: 5 }).success, true);
  assert.equal(saveCalls(scene, ship, id.rock(0), 2).length, 4);
});

test("row 12: a hold save that fails after a pick-up refuses the cycle and is asked for again", { skip }, t => {
  const id = ids();
  const scene = h.buildScene([id.rock(0)]);
  const ship = h.buildMiner(id.ship(0), { kind: "industrial_hireling" });
  saveCalls(scene, ship, id.rock(0), 1);
  h.custody().debitOre(ship, ship.nativeCargoItems[0], 400);
  const original = h.store.flushTableSync;
  t.after(() => { h.store.flushTableSync = original; });
  h.store.flushTableSync = function flushTableSync(table) {
    return table === "npcCargo" ? { success: false, errorMsg: "DISK" } : original.apply(this, arguments);
  };
  assert.equal(h.mine(scene, ship, id.rock(0), 2).success, false);
  h.store.flushTableSync = original;
  assert.equal(h.held(ship.itemID), 600);
  assert.equal(h.rockLeft(scene, id.rock(0)), h.ORIGINAL - 1000);
  const next = saveCalls(scene, ship, id.rock(0), 3);
  assert.equal(next.length, 5, next.join(", "));
  assert.match(next[0], /:npcCargo$/);
  assert.equal(h.held(ship.itemID), 1600);
});

// A 1.0.1 save: the rock debit of an AI miner is saved, its hold is not, the intent is pending. The
// ship now mines another rock: reading that rock does not settle the old intent, only the ship does.
test("row 13: a batched cycle settles an old intent of its ship first", { skip }, t => {
  const id = ids();
  const scene = h.buildScene([id.rock(0), id.rock(1)]);
  const ship = h.buildMiner(id.ship(0));
  const original = h.nativeStore.applyMiningCargoMutation;
  t.after(() => { h.nativeStore.applyMiningCargoMutation = original; delete process.env.EVEJS_NPC_ORE_BATCH; });
  process.env.EVEJS_NPC_ORE_BATCH = "0";
  h.nativeStore.applyMiningCargoMutation = () => ({ success: false, errorMsg: "PROCESS_DIED" });
  assert.equal(h.mine(scene, ship, id.rock(0), 1).success, false);
  h.nativeStore.applyMiningCargoMutation = original;
  delete process.env.EVEJS_NPC_ORE_BATCH;
  const pending = () => Object.values(h.commits.listRecords())
    .filter(row => row.actorID === ship.itemID && row.status === "pending").length;
  assert.equal(pending(), 1);
  assert.equal(h.held(ship.itemID), 0);
  assert.equal(h.mine(scene, ship, id.rock(1), 2).success, true);
  assert.equal(pending(), 0, "the old intent is settled");
  assert.equal(h.held(ship.itemID), 2000);
  assert.equal(h.rockLeft(scene, id.rock(0)), h.ORIGINAL - 1000);
  assert.equal(h.rockLeft(scene, id.rock(1)), h.ORIGINAL - 1000);
});
