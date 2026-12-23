"use strict";

// Mining saves (C50): the reference run behind "nothing changes for pilots". The test file sets
// EVEJS_TEST_STORE_V35=1 and calls testEnv BEFORE requiring this.
//
// Only what a player can see is compared (holds, cycles, ore received, lasers, rocks), so a fix may change how
// and in which order it saves. `journal: true` also compares the cargo revisions (= delivery count) and the
// journal's last delivery, for ships a fix must keep saving exactly. The end of the run lies in the middle of
// a laser cycle: a delivery that lands up to a second late has landed by then.
//
// Game time comes from a FIXED clock (runtimeClock's provider, set by the fleet helper), never from how long a
// tick takes: a faster build must run the very same cycles.
//
// The ore balance is exact, per rock: what a rock lost is what its miners' holds gained.
//
// After the last tick the store is flushed and closed, and a NEW process reads every rock of the system and
// every hold from disk: equal to memory. Without that a fix that forgets to save would pass.
//
// The fleet also holds the edge cases: rocks that run dry, holds that run full, two ships on one rock.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const reference = require("./referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? false : linked.reason;
const fleetKit = require("./miningDeliveryFleet");

const SYSTEM = 30000112; // one belt: a small job that can run beside other servers
const SHIPS = 40;
const RUN_MS = 600_000;
const EDGE = 6; // miners that start with a nearly full hold, and as many rocks nearly empty
const SHARED_PAIRS = 4;

function referenceTest({ name, file, operatorKind = null, journal = false }) {
  const referenceFile = path.join(__dirname, "../fixtures", file);
  let closedForReadBack = false;
  test.after(async () => {
    if (closedForReadBack) return;
    const result = await require("../../src/gameStore").shutdown("mining-unchanged-teardown");
    assert.equal(result.success, true, JSON.stringify(result));
  });

  test(name, { skip, timeout: 540000 }, async t => {
    // The reference is about play, not about this machine's disk: a save that passes the 5 s limit switches an
    // NPC laser off, so the run waits longer for the save worker and refuses to be a result if one still did not land.
    const worker = require("../../src/gameStore/persistenceWorker");
    const waitDirect = worker.waitDirect;
    worker.waitDirect = (seq, _timeoutMs, caller) => waitDirect(seq, 120_000, caller);
    const store = require("../../src/gameStore");
    const flushTableSync = store.flushTableSync;
    let lateSaves = 0;
    store.flushTableSync = (table, options) => {
      const result = flushTableSync(table, options);
      if (result?.success !== true) lateSaves += 1;
      return result;
    };
    t.after(() => { worker.waitDirect = waitDirect; store.flushTableSync = flushTableSync; });

    const fleet = fleetKit.buildFleet({ lasers: SHIPS, sharedPairs: SHARED_PAIRS, system: SYSTEM, operatorKind });
    const ops = require("../../src/services/mining/miningNpcOperations");
    const npcCargo = require("../../src/services/mining/npcMiningCargo");
    const commits = require("../../src/services/mining/miningCargoCommits");
    for (const miner of fleet.miners) {
      assert.equal(miner.entity.operatorKind || null, operatorKind, "the ship's faction");
      assert.equal(miner.entity.transient, true, "NPC hulls of this fleet are runtime-only");
    }

    // Miners 0..5: a nearly full ore hold. Miners 6..11: a nearly empty rock.
    for (const miner of fleet.miners.slice(0, EDGE)) {
      const state = fleet.miningState.getMineableState(fleet.scene, miner.rockID);
      const free = ops.getNpcCargoCapacityM3(miner.entity);
      assert.ok(free > 1000, `an ore hold to fill, capacity ${free}`);
      const quantity = Math.floor((free - 150) / state.unitVolume);
      const granted = npcCargo.appendNpcMiningCargoWithReceipt(miner.entity, state.yieldTypeID, quantity);
      assert.equal(granted.success, true, JSON.stringify(granted));
    }
    for (const miner of fleet.miners.slice(EDGE, 2 * EDGE)) {
      const state = fleet.miningState.getMineableState(fleet.scene, miner.rockID);
      const units = Math.ceil(120 / state.unitVolume);
      assert.equal(fleet.miningState.updateMineableState(fleet.scene, fleet.scene.getEntityByID(miner.rockID),
        { ...state, remainingQuantity: units }).success, true);
    }
    const rockIDs = [...new Set(fleet.miners.map(m => m.rockID))];
    const revision = miner => fleet.cargoRows(miner)[0]?.miningRevision || 0;
    const heldBefore = fleet.miners.map(m => fleet.held(m));
    const revisionBefore = fleet.miners.map(revision);
    const rockBefore = new Map(rockIDs.map(id => [id, fleet.rockLeft(id)]));

    const endMs = Math.floor(RUN_MS / fleet.durationMs) * fleet.durationMs + Math.floor(fleet.durationMs / 2);
    for (let offset = 1000; offset < endMs; offset += 1000) {
      fleet.tickAt(offset);
      await new Promise(resolve => setImmediate(resolve)); // worker acknowledgments need event-loop turns
    }
    fleet.tickAt(endMs);

    const records = journal ? Object.values(commits.listRecords()) : [];
    const rocks = rockIDs.map(id => ({ rock: id, before: rockBefore.get(id), after: fleet.rockLeft(id), saved: fleet.savedRockLeft(id) }));
    const miners = fleet.miners.map((m, i) => {
      const effect = m.entity.activeModuleEffects?.get(m.module.itemID);
      const cycles = fleet.deliveries.filter(d => d.entityID === m.entity.itemID && d.success);
      const record = records.find(row => row.actorID === m.entity.itemID);
      return { miner: i, rock: m.rockID,
        hold: fleet.cargoRows(m).map(row => ({ typeID: row.typeID, quantity: row.quantity })),
        cycles: cycles.length,
        oreReceived: cycles.reduce((sum, d) => sum + d.transferred, 0),
        lastCycleAtMs: cycles.length ? cycles[cycles.length - 1].atMs - fleet.startMs : null,
        ...(journal ? { deliveries: revision(m) - revisionBefore[i],
          lastDeliveryAtMs: record ? record.cycleMs - fleet.startMs : null,
          lastDeliveryState: record?.status || null } : {}),
        laser: effect ? { active: true, nextCycleAtMs: Math.round(effect.nextCycleAtMs - fleet.startMs) } : { active: false } };
    });
    const gain = i => fleet.held(fleet.miners[i]) - heldBefore[i];
    const ore = { dug: rocks.reduce((sum, r) => sum + r.before - r.after, 0),
      held: fleet.miners.reduce((sum, _m, i) => sum + gain(i), 0) };
    const actual = { lasers: fleet.miners.length, durationMs: fleet.durationMs, endMs, ore, miners, rocks };
    const serialized = `${JSON.stringify(actual, null, 1)}\n`;
    const out = path.join(process.env.TMPDIR || os.tmpdir(), `c50-actual-${file}`);
    fs.writeFileSync(out, serialized);

    // The run has to mean something before it may be a reference.
    assert.equal(lateSaves, 0, `NOT A RESULT: ${lateSaves} saves did not land in time on this machine; run again`);
    const cycles = miners.reduce((sum, m) => sum + m.cycles, 0);
    const wasted = fleet.deliveries.reduce((sum, d) => sum + d.wasted + d.critical, 0);
    const stops = fleet.deliveries.filter(d => !d.success).reduce((map, d) => ({ ...map, [d.stopReason]: (map[d.stopReason] || 0) + 1 }), {});
    t.diagnostic(`cycle ${fleet.durationMs} ms, ${cycles} delivered cycles, ore dug ${ore.dug} = held ${ore.held}, ` +
      `lasers off ${miners.filter(m => !m.laser.active).length}, stops ${JSON.stringify(stops)}; written to ${out}`);
    assert.ok(cycles >= 1000, `${cycles} delivered cycles`);
    assert.equal(wasted, 0, "no waste and no critical roll, so ore dug must equal ore held");
    for (const rock of rocks) {
      const gained = fleet.miners.reduce((sum, m, i) => sum + (m.rockID === rock.rock ? gain(i) : 0), 0);
      assert.equal(gained, rock.before - rock.after, `rock ${rock.rock}: ore gained by its miners equals ore taken from it`);
    }
    assert.ok(miners.slice(0, EDGE).every(m => !m.laser.active), "the nearly full holds filled and the lasers stopped");
    assert.ok(rocks.filter(r => r.after === 0).length >= EDGE, "the nearly empty rocks ran dry");

    // Disk = memory: flush, close, and read the throw-away store again in a new process.
    store.flushAllSync();
    const persisted = store.read("miningRuntimeState", `/systems/${fleet.systemID}/entities`);
    assert.equal(persisted.success, true);
    const memory = {
      rocks: Object.fromEntries(Object.entries(persisted.data).map(([id, rock]) => [id, rock.remainingQuantity])),
      holds: fleet.miners.map(m => fleet.cargoRows(m).map(row => [row.cargoID, row.typeID, row.quantity])),
    };
    for (const rock of rocks) assert.equal(memory.rocks[String(rock.rock)], rock.after, `rock ${rock.rock} in memory`);
    closedForReadBack = true;
    const closed = await store.shutdown("mining-unchanged-readback");
    assert.equal(closed.success, true, JSON.stringify(closed));
    const holdIDs = memory.holds.map(rows => rows.map(([cargoID]) => cargoID));
    const script = `require(${JSON.stringify(path.join(__dirname, "testEnv"))})({ durableFenceQueue: true });
      const store = require(${JSON.stringify(path.join(__dirname, "../../src/gameStore"))});
      store.ensureTable("miningRuntimeState"); store.ensureTable("npcCargo");
      const rocks = store.read("miningRuntimeState", "/systems/${fleet.systemID}/entities").data;
      const holds = ${JSON.stringify(holdIDs)}.map(ids => ids.map(id => {
        const row = store.read("npcCargo", "/cargo/" + id).data; return row ? [row.cargoID, row.typeID, row.quantity] : [id, null, null]; }));
      process.stdout.write("\\nDISK " + JSON.stringify({ holds,
        rocks: Object.fromEntries(Object.entries(rocks || {}).map(([id, rock]) => [id, rock.remainingQuantity])) }) + "\\n");
      store.shutdown("readback").then(() => process.exit(0));`;
    const child = spawnSync(process.execPath, ["--max-old-space-size=1024", "-e", script],
      { env: process.env, encoding: "utf8", timeout: 200000, maxBuffer: 64 * 1024 * 1024 });
    assert.equal(child.status, 0, child.stderr);
    const line = child.stdout.split("\n").find(row => row.startsWith("DISK "));
    assert.ok(line, "the new process read the store");
    const disk = JSON.parse(line.slice(5));
    t.diagnostic(`read back in a new process: ${Object.keys(disk.rocks).length} rocks, ${disk.holds.length} holds`);
    assert.deepStrictEqual(disk, memory, "every rock and hold on disk equals memory");

    if (process.env.C50_WRITE_REFERENCE === "1") fs.writeFileSync(referenceFile, serialized);
    const recorded = fs.readFileSync(referenceFile, "utf8");
    assert.deepStrictEqual(actual, JSON.parse(recorded),
      "ore, cycles, delivery times, lasers, holds and rocks equal the reference of the unfixed build");
    assert.equal(serialized, recorded, "byte for byte");
  });
}

module.exports = { referenceTest, SYSTEM, SHIPS };
