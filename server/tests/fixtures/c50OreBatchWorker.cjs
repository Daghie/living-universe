"use strict";
// C50b game process: the real mining cycle, journal, native store and ore custody on a throw-away
// store the parent made. C50_MODE names the scenario; it writes its report to <store root>/<mode>.json.
// "crash" scenarios write the report and then kill their own process without another event-loop turn.
require("../helpers/testEnv")();
require("../helpers/referenceData").linkReferenceData();
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const h = require("../helpers/c50OreBatch");
const playerCargo = require("../../src/services/mining/playerMiningCargo");
const custodyStore = require("../../src/services/mining/miningCustodyStore").getDefaultMiningCustodyStore();

const mode = process.env.C50_MODE;
const BASE = 9_600_000;
const ROCK = n => BASE + 500 + n;
const SHIP = n => BASE + n;
const COMPANY = 98_000_001;
const OP = `${COMPANY}-7001`;
const ISSUED_HULL = 1_990_101;
const ISSUED_MODULE = 9_400_103;
const read = (table, key) => { const result = h.store.read(table, key); return result.success ? result.data : null; };
const ok = result => { if (!result || result.success !== true) throw Error(JSON.stringify(result)); return result; };

function report(value) {
  fs.writeFileSync(path.join(process.env.EVEJS_TEST_STORE_ROOT, `${mode}.json`), JSON.stringify(value));
}
function crash(value) {
  report(value);
  process.kill(process.pid, "SIGKILL");
}
async function finish(value) {
  ok(await h.store.shutdown(`c50b-${mode}`));
  report(value);
  process.exit(0);
}

// What the store holds now. Right after a start this is what the last process left on disk.
// A copy: the store hands out its own objects, and the start below empties some of them.
function snapshot() {
  const rocks = {};
  for (let n = 0; n < 4; n += 1) {
    const row = read("miningRuntimeState", `/systems/${h.SYSTEM}/entities/${ROCK(n)}`);
    if (row) rocks[n] = row.remainingQuantity;
  }
  const holds = {};
  for (const row of Object.values(read("npcCargo", "/cargo") || {})) {
    if (!row.miningDeleted && !row.moduleID) holds[row.entityID] = (holds[row.entityID] || 0) + row.quantity;
  }
  return structuredClone({ rocks, holds,
    holdings: read("miningCustodyState", "/holdingsByEntityID") || {},
    ledger: read("miningCustodyState", "/ledger") || {},
    intents: Object.values(h.commits.listRecords()).filter(row => row.status).map(row => row.status).sort(),
    wreckItems: h.nativeStore.listNativeWreckItems().map(row => row.quantity) });
}

// The part of a start that reads mining saves: the journal, the ore custody, and for a saved
// flight hull the safe return that the Living Universe start makes (a refusal there stops it).
async function boot() {
  const before = snapshot();
  let grants = 0;
  playerCargo.apply = () => { grants += 1; return { success: true, data: { changes: [] } }; };
  const reconciled = h.commits.reconcile();
  const prior = h.commits.readPriorCorpMining(OP);
  h.custody().restoreFromStore({ nowMs: h.T0, reason: "process_restart" });
  const safeReturns = [];
  for (const shipID of [SHIP(1)]) {
    if (!h.nativeStore.getNativeEntity(shipID)?.livingUniverseActorID) continue;
    if (!Object.keys(h.custody().getEntityHoldings(shipID) || {}).length) continue;
    try {
      safeReturns.push(h.custody().recordSafeReturn({ id: `c50b-${shipID}`, entityID: shipID, stationID: 60000004,
        atMs: h.T0, cargo: h.rows(shipID) }));
    } catch (error) { safeReturns.push(error.message); }
  }
  ok(h.store.flushAllSync());
  await finish({ before, after: snapshot(), grants, reconciled: reconciled.success,
    refusal: reconciled.success ? null : reconciled.errorMsg,
    priorRead: prior.success, safeReturns });
}

function base(count) {
  const scene = h.buildScene(Array.from({ length: count }, (_, n) => ROCK(n)));
  ok(h.store.flushAllSync());
  return scene;
}
const miner = (n, options) => h.buildMiner(SHIP(n), options);
function mined(scene, ship, rock, cycle = 1, options) {
  const result = h.mine(scene, ship, ROCK(rock), cycle, options);
  if (!result.success) throw Error(`cycle: ${JSON.stringify(result)}`);
}

const scenarios = {
  async flush() {
    const scene = base(3);
    const ships = [0, 1, 2].map(n => miner(n));
    for (const cycle of [1, 2, 3]) ships.forEach((ship, n) => mined(scene, ship, n, cycle));
    await finish({ rocks: Object.fromEntries([0, 1, 2].map(n => [n, h.rockLeft(scene, ROCK(n))])),
      holds: Object.fromEntries(ships.map(ship => [ship.itemID, h.held(ship.itemID)])) });
  },
  async read() { await finish(snapshot()); },
  boot,
  // The disk refuses every write for six seconds while the lasers cycle.
  async late() {
    const scene = base(2);
    const ships = [0, 1].map(n => miner(n));
    ships.forEach((ship, n) => mined(scene, ship, n)); // every table is loaded, as on a running world
    ok(h.store.flushAllSync());
    const Database = require("better-sqlite3");
    const lock = new Database(path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite"), { fileMustExist: true });
    lock.exec("BEGIN IMMEDIATE");
    const runs = [];
    const cycle = number => runs.push(h.countSaves(() => ships.map((ship, n) => h.mine(scene, ship, ROCK(n), number))));
    cycle(2);
    await delay(6000);
    cycle(3);
    const heldWhileLate = ships.map(ship => h.held(ship.itemID));
    lock.exec("COMMIT");
    lock.close();
    await finish({ calls: runs.flatMap(run => run.calls), cycles: runs.flatMap(run => run.value.map(v => v.success)),
      heldWhileLate, rocks: { 0: h.rockLeft(scene, ROCK(0)), 1: h.rockLeft(scene, ROCK(1)) },
      holds: Object.fromEntries(ships.map(ship => [ship.itemID, h.held(ship.itemID)])) });
  },
  // K1: the ore ledger reaches the disk, the unsaved hold does not. One hull is saved itself.
  async k1() {
    const scene = base(2);
    const flight = miner(0);
    const saved = miner(1, { transient: false });
    ok(h.store.flushAllSync());
    mined(scene, saved, 1);
    mined(scene, flight, 0);
    custodyStore.saveLedger(h.custody().getLedgerSnapshot());
    ok(h.store.flushTableSync("miningCustodyState"));
    crash({ memory: [h.held(flight.itemID), h.held(saved.itemID)],
      holdings: [h.custody().getEntityHoldings(flight.itemID), h.custody().getEntityHoldings(saved.itemID)],
      disk: snapshot().holdings });
  },
  // K2: only the rock reaches the disk, then only the hold.
  async k2rock() {
    const scene = base(1);
    mined(scene, miner(0), 0);
    ok(h.store.flushTableSync("miningRuntimeState"));
    crash({});
  },
  async k2hold() {
    const scene = base(1);
    mined(scene, miner(0), 0);
    ok(h.store.flushTableSync("npcCargo"));
    crash({});
  },
  // K3: a player's intent is on disk, the AI debit on the same rock is not. The process dies before
  // the grant ("ungranted") or between the grant and the player's rock debit ("granted").
  async k3player() {
    const scene = base(1);
    mined(scene, miner(0), 0);
    const granted = process.env.C50_GRANTED === "1";
    let grants = 0;
    const die = () => crash({ grants });
    playerCargo.apply = () => { if (!granted) die(); grants += 1; return { success: true, data: { changes: [] } }; };
    const original = h.miningState.commitCargoDepletion;
    h.miningState.commitCargoDepletion = (record, options = {}) => (options.validateOnly ? original(record, options) : die());
    h.commits.extractPlayer({ scene, entity: { itemID: SHIP(9), transient: false }, target: { itemID: ROCK(0) },
      state: h.miningState.getMineableState(scene, ROCK(0)), moduleID: 1, cycleMs: h.T0 + 1, transferred: 1000,
      mined: 1000, wasted: 0, player: { characterID: h.OWNER, flagID: 5 } });
    throw Error("the player's commit did not reach the crash point");
  },
  // K3 for a paid op laser of the player's corporation.
  async k3paid() {
    const scene = base(1);
    mined(scene, miner(0), 0);
    const paid = h.buildMiner(SHIP(5), { kind: "industrial_hireling", transient: false,
      issued: { opID: OP, characterID: h.OWNER, itemID: ISSUED_HULL, moduleBindings: [{ itemID: ISSUED_MODULE,
        projectionID: SHIP(5) * 10 + 1, typeID: h.MODULE_TYPE, flagID: h.MODULE_FLAG }] } });
    const admission = ok(h.commits.admitPaidCorpMining({ entity: paid, moduleID: SHIP(5) * 10 + 1, systemID: h.SYSTEM,
      targetID: ROCK(0), now: h.T0, durationMs: h.DURATION, capacitorBefore: 200, chargeGJ: 15 }));
    const original = h.miningState.commitCargoDepletion;
    h.miningState.commitCargoDepletion = (record, options = {}) =>
      (options.validateOnly ? original(record, options) : crash({}));
    h.mine(scene, paid, ROCK(0), 1, { paid: admission.data });
    throw Error("the paid cycle did not reach the crash point");
  },
  // PRE b: an exact miner's hold is rewritten with no waiting save (a hauler's pick-up; on a saved hull,
  // drone ore in a new hold), then its laser cycles. C50_KILL: "intent" = killed right after that cycle's
  // intent is saved, a number n = after its n-th waiting save, "stop" = no cycle, clean shutdown.
  async pickup() {
    const scene = base(1);
    const saved = process.env.C50_KIND === "saved";
    const ship = miner(1, saved ? { transient: false } : { kind: process.env.C50_KIND });
    ok(h.store.flushAllSync()); // a saved hull is on disk before it mines
    if (saved) {
      h.custody().creditOre(ship, h.ORE, 300);
    } else {
      mined(scene, ship, 0, 1);
      h.custody().debitOre(ship, ship.nativeCargoItems[0], 400);
    }
    const kill = process.env.C50_KILL;
    if (kill === "stop") return finish({ held: h.held(ship.itemID) });
    const original = h.store.flushTableSync;
    let saves = 0;
    h.store.flushTableSync = function flushTableSync(table, options) {
      const result = original.apply(this, arguments);
      saves += 1;
      if (kill === "intent" ? options?.caller === "mining.cargoCommitNpc" : saves === Number(kill)) crash({ saves });
      return result;
    };
    mined(scene, ship, 0, 2);
    throw Error(`the cycle did not reach the crash point (${saves} waiting saves)`);
  },
  // K4: killed inside the wreck transfer of a hold that was never saved.
  async k4() {
    const scene = base(1);
    const ship = miner(0);
    mined(scene, ship, 0);
    const wreckID = h.nativeStore.allocateWreckID().data;
    const cargo = h.rows(ship.itemID);
    const original = h.store.flushTablesSync;
    let flushes = 0;
    h.store.flushTablesSync = function flushTablesSync(...args) {
      flushes += 1;
      if (flushes === 2) crash({ shipID: ship.itemID }); // the record is saved; the wreck is not
      return original.apply(this, args);
    };
    h.nativeStore.commitMiningCargoWreckTransfer({ entityID: ship.itemID, transient: true,
      wreck: { wreckID, systemID: h.SYSTEM, typeID: 26468, ownerID: h.OWNER },
      items: cargo.map((row, n) => ({ wreckItemID: wreckID * 10 + n + 1, wreckID, typeID: row.typeID,
        quantity: row.quantity })), cargo });
    throw Error("the wreck transfer did not reach the crash point");
  },
};

scenarios[mode]().catch(error => { console.error(error); process.exit(1); });
