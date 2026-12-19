"use strict";

// The mining cargo journal (miningCargoCommits) kept one record for each NPC ship and laser, for good. At 100,000
// records commit() refuses every producer it does not know yet, a player's laser too. Each NPC commit now removes the
// records nobody can read again, at most 25 looked at per commit. These rows drive the real journal on a scratch store.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const store = require("../src/gameStore");
const commits = require("../src/services/mining/miningCargoCommits");
const native = require("../src/space/npc/nativeNpcStore");
const playerCargo = require("../src/services/mining/playerMiningCargo");
const logger = require("../src/utils/logger");
const { createTableRepository } = require("../src/gameStore/tableRepository");

const TABLE = "miningCargoCommits";
const SYSTEM = 30_000_162;
const EARLIER_RUN = "00000000-0000-4000-8000-000000000001";
const THIS_RUN = native.miningCargoOwnerInstanceID;
const LIMIT = 100_000;
const LOOK = 25; // a literal: the most records one commit may look at

const repo = createTableRepository("service:mining");
const keys = () => Object.keys(commits.listRecords());

function completed(key, actorID, extra = {}) {
  return { status: "completed", commandID: `npc-mining:${key}:1000`, actorID, resourceID: 1, systemID: SYSTEM, cycleMs: 1_000, ...extra };
}
function earlierRun(count) {
  return Object.fromEntries(Array.from({ length: count }, (_, n) => {
    const key = `${EARLIER_RUN}:${980_000_000 + n}:${990_000_000 + n}`;
    return [key, completed(key, 980_000_000 + n)];
  }));
}
function seed(rows) {
  repo.ensureTable(TABLE);
  assert.equal(repo.write(TABLE, "/", rows).success, true);
  assert.equal(repo.flushTableSync(TABLE, { caller: "prune.seed" }).success, true);
}

// One cycle that wastes its ore, so the NPC commit needs no hold; the rock row is real.
let rockSerial = 6_100_000;
function cycle(shipID, { player = null, cycleMs = 5_000 } = {}) {
  const rockID = rockSerial += 1;
  const rock = { entityID: rockID, beltID: 40_000_001, yieldTypeID: 1_230, yieldKind: "ore", unitVolume: 0.1,
    originalQuantity: 1_000, remainingQuantity: 1_000, lastCargoCommit: null };
  repo.ensureTable("miningRuntimeState");
  assert.equal(repo.write("miningRuntimeState", `/systems/${SYSTEM}/entities/${rockID}`, rock).success, true);
  return commits.commit({ scene: { systemID: SYSTEM }, entity: { itemID: shipID, transient: !player, nativeNpc: !player },
    target: { itemID: rockID }, state: rock, moduleID: shipID + 1, cycleMs,
    transferred: player ? 10 : 0, mined: player ? 10 : 0, wasted: player ? 0 : 10, critical: 0, player });
}
function stubPlayerGrant(t) {
  const original = playerCargo.apply;
  playerCargo.apply = () => ({ success: true, data: { changes: [] } });
  t.after(() => { playerCargo.apply = original; });
}

test("only records that nothing reads again go", () => {
  const shipThere = 980_700_001;
  assert.equal(native.upsertNativeEntity({ entityID: shipThere, systemID: SYSTEM, nativeNpc: true }, { transient: true }).success, true);
  const opID = "98000001-7001";
  const paidKey = `corp-paid:${opID}:9300001:${EARLIER_RUN}:1000`;
  const slot = { phase: "extracted", opID, characterID: 9_100_001, issuedHullID: 1_900_001, issuedModuleID: 9_300_001,
    entityID: 9_400_001, ownerInstanceID: EARLIER_RUN, systemID: SYSTEM, targetID: 1, extractionKey: paidKey, remainingMs: 0 };
  const row = (run, ship) => `${run}:${ship}:1`;
  const kept = {
    [row(EARLIER_RUN, 980_700_010)]: completed(row(EARLIER_RUN, 980_700_010), 980_700_010, { status: "cancelled" }),
    [row(THIS_RUN, shipThere)]: completed(row(THIS_RUN, shipThere), shipThere),
    "player:9500007:1": completed("player:9500007:1", 9_500_007, { commandID: "player-mining:player:9500007:1:1000", player: { characterID: 9_000_004 } }),
    [paidKey]: completed(paidKey, slot.entityID, { commandID: paidKey, state: { lastCargoCommit: paidKey } }),
    [`paid-corp:${opID}`]: { [slot.issuedModuleID]: slot },
  };
  const gone = {
    [row(EARLIER_RUN, 980_700_020)]: completed(row(EARLIER_RUN, 980_700_020), 980_700_020),
    [row(THIS_RUN, 980_700_021)]: completed(row(THIS_RUN, 980_700_021), 980_700_021),
    "980700022:1": completed("980700022:1", 980_700_022), // a saved ship without a row
  };
  seed({ ...kept, ...gone });
  for (let n = 0; n < 6; n += 1) assert.equal(cycle(980_710_000 + n * 10).success, true);
  const left = keys();
  for (const key of Object.keys(kept)) assert.ok(left.includes(key), `${key} must stay`);
  for (const key of Object.keys(gone)) assert.ok(!left.includes(key), `${key} must go`);
  assert.equal(commits.closePriorPaidCorpMining(opID).success, true);
  const holds = commits.completedMiningHolds(98_000_001, opID);
  assert.equal(holds.success, true, `the op's receipt is still read: ${holds.errorMsg}`);
});

test("a completed record whose save timed out stays", (t) => {
  seed({});
  const original = store.flushTableSync;
  let flushes = 0;
  store.flushTableSync = (table, options) => (table === TABLE && (flushes += 1) === 2
    ? { success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true, timedOut: true } : original(table, options));
  t.after(() => { store.flushTableSync = original; });
  cycle(980_800_001); // flush 1 saves the intent, flush 2 (completed) times out
  const key = `${THIS_RUN}:980800001:980800002`;
  assert.ok(commits.listRecords()[key]);
  for (let n = 0; n < 4; n += 1) cycle(980_810_000 + n * 10);
  assert.ok(commits.listRecords()[key], "its save is not known to be on the disk");
});

test("one commit removes at most 25 records, and the removal is saved", () => {
  seed(earlierRun(60));
  const left = () => keys().filter((key) => key.startsWith(EARLIER_RUN)).length;
  const seen = [];
  for (let n = 0; n < 6; n += 1) {
    assert.equal(cycle(980_600_000 + n * 10).success, true);
    seen.push(left());
  }
  assert.ok(seen.every((count, index) => (index ? seen[index - 1] : 60) - count <= LOOK), `left after each commit: ${seen}`);
  assert.equal(left(), 0);
  const saved = store.readPersisted(TABLE, "/");
  assert.equal(Object.keys(saved.data).filter((key) => key.startsWith(EARLIER_RUN)).length, 0, "the deletes reached the disk");
});

test("a table full of records from earlier runs takes new lasers, an NPC's and a player's", (t) => {
  stubPlayerGrant(t);
  seed(earlierRun(LIMIT));
  const player = cycle(9_500_001, { player: { characterID: 9_000_003, flagID: 5 } });
  assert.equal(player.success, true, `the player's laser: ${player.errorMsg}`);
  const npc = cycle(980_500_001);
  assert.equal(npc.success, true, `the NPC's laser: ${npc.errorMsg}`);
  assert.ok(keys().length <= LIMIT);
});

// Last, on the full table of the row above: the failure stops the clean-up for the rest of the process.
test("a failed removal never fails the commit; it stops the clean-up with one warning", (t) => {
  const before = keys().filter((key) => key.startsWith(EARLIER_RUN)).length;
  assert.ok(before > 4 * LOOK);
  const warnings = [];
  t.mock.method(logger, "warn", (line) => { warnings.push(String(line)); });
  const original = store.remove;
  store.remove = (table, at) => (table === TABLE ? { success: false, errorMsg: "REMOVE_REFUSED" } : original(table, at));
  t.after(() => { store.remove = original; });
  for (let n = 0; n < 4; n += 1) assert.equal(cycle(980_900_000 + n * 10).success, true);
  assert.equal(keys().filter((key) => key.startsWith(EARLIER_RUN)).length, before);
  assert.equal(warnings.filter((line) => line.includes("REMOVE_REFUSED")).length, 1, warnings.join("\n"));
});
