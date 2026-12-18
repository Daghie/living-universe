"use strict";

require("./helpers/testEnv")();

// Fleet ops and roams burn ammo: each dps or tackle attendee draws one load
// per 20 minutes the op spends fighting (every second fighting chunk off
// grid, every second running chunk on grid), a roam one load per stop where
// it fought. A fleet short of ammo still fights; the report says how many
// loads were missing.

const assert = require("node:assert/strict");
const test = require("node:test");

const { createAmmoUse } = require("../src/_secondary/playerCorporations/jobs/ammoUse");
const { executeOpsCommand } = require("../src/_secondary/playerCorporations/playerCorpOpsCommand");
const { CEO_ID, CORP_ID, KESTREL, MINUTE, SYSTEM_ID, advanceTo, buildOps, finish, member, startFleetOp } = require("./helpers/playerCorp/opsHarness");

const LAUNCHER = 499;
const MISSILE = 209;
const RUNG = {
  hullTypeID: KESTREL,
  fit: { name: "[Auto Corp] Kestrel" },
  modules: [{ typeID: LAUNCHER, quantity: 4 }],
  charges: [{ typeID: MISSILE, moduleTypeIDs: [LAUNCHER], quantityPerModule: 40 }],
};
const LOAD = 160;

// The ammo hook as playerCorporations/wiring.js builds it, over a fake Consumables division.
function ammoFor(roster, quantity) {
  const items = new Map([[71, { itemID: 71, typeID: MISSILE, ownerID: CORP_ID, quantity }]]);
  const receipts = new Set();
  const ammoUse = createAmmoUse({
    rungOf: (_member, typeID) => (typeID === KESTREL ? RUNG : null),
    listConsumableStacks: () => [...items.values()].filter((item) => item.quantity > 0),
    itemStore: () => ({
      consumeInventoryItemQuantityIdempotent: (itemID, wanted, { receiptKey }) => {
        if (receipts.has(receiptKey)) return { success: true };
        const item = items.get(itemID);
        if (!item || item.quantity < wanted) return { success: false, errorMsg: "INSUFFICIENT_ITEMS" };
        item.quantity -= wanted;
        receipts.add(receiptKey);
        return { success: true };
      },
    }),
    now: () => 1_800_000_000_000,
  });
  const calls = [];
  return {
    ammoUse,
    items,
    calls,
    ammo: ({ corporationID, opID, unit, attendees, atMs, replayOnly }) => {
      if (!replayOnly) calls.push({ unit, characterIDs: attendees.map((attendee) => attendee.characterID) });
      return ammoUse.onFight({
        corporationID,
        opID,
        unit,
        atMs,
        replayOnly,
        attendees: attendees.map((attendee) => ({
          characterID: attendee.characterID,
          shipTypeID: attendee.shipTypeID,
          member: roster.find((entry) => entry.characterID === attendee.characterID),
        })),
      });
    },
  };
}

const ROSTER = [member(90000010, "Pilot Ten"), member(90000011, "Pilot Eleven"), member(90000012, "Logi Twelve", "logistics")];

test("a pending withdrawal holds fleet credit and a queued recall across op restart", () => {
  const supply = ammoFor(ROSTER, 100 * LOAD);
  const harness = buildOps({ roster: ROSTER, ammo: () => ({ loads: 0, missing: 0, pending: true }) });
  const opID = startFleetOp(harness);
  const prior = harness.ops.getOp(CORP_ID, opID);
  advanceTo(harness, opID, harness.clock.nowMs + 10 * MINUTE);
  const pending = harness.ops.getOp(CORP_ID, opID);
  assert.equal(pending.chunks, prior.chunks);
  assert.deepEqual(pending.combat, prior.combat);
  assert.ok(pending.ammoRetryAtMs > harness.clock.nowMs);
  const recalled = harness.ops.recall({ ...harness.base, opID });
  assert.equal(recalled.success, true, recalled.errorMsg);
  assert.equal(recalled.data.op.status, "running");
  assert.equal(recalled.data.op.returnAfterAmmo, "Recalled");

  const again = restartFrom(harness, harness.repo.snapshot(), supply);
  advanceTo(again, opID, pending.ammoRetryAtMs + 20 * MINUTE);
  const resumed = again.ops.getOp(CORP_ID, opID);
  assert.equal(resumed.status, "returning");
  assert.equal(resumed.chunks, (prior.chunks || 0) + 1);
  assert.equal(resumed.ammoRetryAtMs, undefined);
  assert.deepEqual(supply.calls.map(call => call.unit), ["slot:0"]);
  assert.equal(supply.items.get(71).quantity, 98 * LOAD);
  assert.deepEqual(resumed.stockAmmoUsage, { roundsByType: { [MISSILE]: 2 * LOAD }, complete: true });
});

test("a hold op off grid burns a load per dps member for each 20 minutes it fought, and the logi burns none", () => {
  const supply = ammoFor(ROSTER, 100 * LOAD);
  const harness = buildOps({ roster: ROSTER, ammo: supply.ammo });
  const opID = startFleetOp(harness);
  // Six chunks fought in the hour: three 20 minute slots, each drawn at its first chunk.
  advanceTo(harness, opID, harness.clock.nowMs + 60 * MINUTE);
  const closed = finish(harness, opID);
  assert.equal(closed.data.report.endWhy, "Time limit reached");
  assert.deepEqual(supply.calls.map((call) => call.unit), ["slot:0", "slot:1", "slot:2"]);
  assert.ok(supply.calls.every((call) => call.characterIDs.join() === "90000010,90000011"), "dps only, never the logi");
  assert.equal(supply.items.get(71).quantity, 100 * LOAD - 3 * 2 * LOAD);
  assert.equal(closed.data.report.ammoShort, 0);
  assert.deepEqual(closed.data.report.stockAmmoUsage, { roundsByType: { [MISSILE]: 6 * LOAD }, complete: true });
  assert.deepEqual(supply.ammoUse.targets(CORP_ID), [{ typeID: MISSILE, quantity: 6 * LOAD }], "the same 7 day target");
});

// A restart that loses what was saved since: the op row goes back to `saved`,
// the ammo already taken stays taken. Returns a fresh ops service over it.
function restartFrom(harness, saved, supply, extra = {}) {
  harness.repo.restore(saved);
  const again = buildOps({ roster: ROSTER, repo: harness.repo, startMs: harness.clock.nowMs, ammo: supply.ammo, ...extra });
  again.clock.nowMs = harness.clock.nowMs;
  return again;
}

// What was saved, with every attendee's hull class unknown: off grid, such an
// op fights but earns nothing (its pace is zero).
function withNoPace(saved) {
  const copy = JSON.parse(JSON.stringify(saved));
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.hullClass === "frigate") node.hullClass = "unknown";
    Object.values(node).forEach(walk);
  };
  walk(copy);
  return copy;
}

test("a chunk replayed after a restart draws nothing more, however the replay fights it", () => {
  const supply = ammoFor(ROSTER, 100 * LOAD);
  const first = buildOps({ roster: ROSTER, ammo: supply.ammo, squads: { isLive: () => true, standDown: () => null } });
  const opID = startFleetOp(first);
  const startMs = first.clock.nowMs;
  const saved = first.repo.snapshot();
  // On grid for the first 20 minutes: slot 0 draws.
  advanceTo(first, opID, startMs + 20 * MINUTE);
  const afterFirst = supply.items.get(71).quantity;
  assert.equal(afterFirst, 100 * LOAD - 2 * LOAD);
  // Crash: the op was not saved. The replay fights the same chunks off grid
  // and earns nothing.
  const replay = restartFrom(first, withNoPace(saved), supply);
  advanceTo(replay, opID, startMs + 20 * MINUTE);
  assert.equal(replay.ops.getOp(CORP_ID, opID).chunks, 2, "the chunks were settled again");
  assert.equal(replay.ops.getOp(CORP_ID, opID).combat.bounty, 0, "and earned nothing");
  assert.equal(supply.items.get(71).quantity, afterFirst, "no extra load");
  assert.deepEqual(replay.ops.getOp(CORP_ID, opID).stockAmmoUsage,
    { roundsByType: { [MISSILE]: 2 * LOAD }, complete: true }, "the prior debit still belongs to this slot");
});

test("a partial replay does not take fresh stock or hide the unserved pilot when the fight resumes", () => {
  const supply = ammoFor(ROSTER, 100 * LOAD);
  const first = buildOps({ roster: ROSTER, ammo: supply.ammo });
  const opID = startFleetOp(first);
  const startMs = first.clock.nowMs;
  const saved = first.repo.snapshot();
  const [pilot] = ROSTER;
  supply.ammoUse.onFight({ corporationID: CORP_ID, opID, unit: "slot:0", atMs: startMs,
    attendees: [{ characterID: pilot.characterID, shipTypeID: KESTREL, member: pilot }] });
  let observed = false;
  const replay = restartFrom(first, withNoPace(saved), supply, {
    squads: { isLive: () => observed, standDown: () => null },
  });
  advanceTo(replay, opID, startMs + 10 * MINUTE);
  assert.equal(supply.items.get(71).quantity, 99 * LOAD);
  assert.deepEqual(replay.ops.getOp(CORP_ID, opID).stockAmmoUsage,
    { roundsByType: { [MISSILE]: LOAD }, complete: true });
  observed = true;
  advanceTo(replay, opID, startMs + 20 * MINUTE);
  assert.equal(supply.items.get(71).quantity, 98 * LOAD);
  assert.deepEqual(replay.ops.getOp(CORP_ID, opID).stockAmmoUsage,
    { roundsByType: { [MISSILE]: 2 * LOAD }, complete: true });
});

test("a replay that fights some chunks on grid and some off still draws each slot once", () => {
  const supply = ammoFor(ROSTER, 100 * LOAD);
  const first = buildOps({ roster: ROSTER, ammo: supply.ammo, squads: { isLive: () => true, standDown: () => null } });
  const opID = startFleetOp(first);
  const startMs = first.clock.nowMs;
  const saved = first.repo.snapshot();
  advanceTo(first, opID, startMs + 40 * MINUTE);
  const afterFirst = supply.items.get(71).quantity;
  assert.equal(afterFirst, 100 * LOAD - 2 * 2 * LOAD, "slots 0 and 1");
  // The replay is on grid for chunks 0 and 2 and off grid, earning nothing,
  // for chunks 1 and 3. Counting the fighting chunks, it would draw at chunk
  // 2 where the first run drew at chunks 1 and 3.
  let chunk = 0;
  const squads = { isLive: () => chunk++ % 2 === 0, standDown: () => null };
  const replay = restartFrom(first, withNoPace(saved), supply, { squads });
  advanceTo(replay, opID, startMs + 40 * MINUTE);
  assert.equal(replay.ops.getOp(CORP_ID, opID).chunks, 4);
  assert.equal(supply.items.get(71).quantity, afterFirst, "no extra load");
});

test("an op that switches between grid and off grid inside one slot draws once", () => {
  const supply = ammoFor(ROSTER, 100 * LOAD);
  let live = true;
  const harness = buildOps({ roster: ROSTER, ammo: supply.ammo, squads: { isLive: () => live, standDown: () => null } });
  const opID = startFleetOp(harness);
  const startMs = harness.clock.nowMs;
  advanceTo(harness, opID, startMs + 10 * MINUTE);
  live = false;
  advanceTo(harness, opID, startMs + 20 * MINUTE);
  assert.deepEqual(supply.calls.map((call) => call.unit), ["slot:0"]);
  assert.equal(supply.items.get(71).quantity, 100 * LOAD - 2 * LOAD);
});

test("a fleet short of ammo still fights; the report counts the loads missing", () => {
  const supply = ammoFor(ROSTER, 0);
  const harness = buildOps({ roster: ROSTER, ammo: supply.ammo });
  const opID = startFleetOp(harness);
  advanceTo(harness, opID, harness.clock.nowMs + 60 * MINUTE);
  const closed = finish(harness, opID);
  const report = closed.data.report;
  assert.ok(report.combat.kills > 0, "it fought anyway");
  assert.ok(report.combat.bounty > 0);
  assert.equal(report.ammoShort, 6, "3 loads x 2 members");
  const text = executeOpsCommand(["report", "1"], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID }).message;
  assert.match(text, /ammo short: 6 loads missing/);
  assert.ok(supply.ammoUse.targets(CORP_ID).length > 0, "unfilled use still sets the target");
});

test("an op with ammo to spare has no short line", () => {
  const supply = ammoFor(ROSTER, 100 * LOAD);
  const harness = buildOps({ roster: ROSTER, ammo: supply.ammo });
  const opID = startFleetOp(harness);
  advanceTo(harness, opID, harness.clock.nowMs + 60 * MINUTE);
  finish(harness, opID);
  const text = executeOpsCommand(["report", "1"], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID }).message;
  assert.doesNotMatch(text, /ammo short/);
});

test("a chunk in which nothing was fought burns nothing", () => {
  const supply = ammoFor(ROSTER, 100 * LOAD);
  // Nobody with guns: the logi alone has no pace, so no chunk earns.
  const logiOnly = [member(90000012, "Logi Twelve", "logistics")];
  const harness = buildOps({ roster: logiOnly, ammo: supply.ammo });
  const opID = startFleetOp(harness);
  advanceTo(harness, opID, harness.clock.nowMs + 60 * MINUTE);
  assert.deepEqual(supply.calls, []);
});

test("on grid, the running time burns a load per dps member every 20 minutes", () => {
  const supply = ammoFor(ROSTER, 100 * LOAD);
  const squads = { isLive: () => true, standDown: () => null };
  const harness = buildOps({ roster: ROSTER, ammo: supply.ammo, squads });
  const opID = startFleetOp(harness);
  advanceTo(harness, opID, harness.clock.nowMs + 60 * MINUTE);
  assert.deepEqual(supply.calls.map((call) => call.unit), ["slot:0", "slot:1", "slot:2"]);
  assert.equal(supply.items.get(71).quantity, 100 * LOAD - 6 * LOAD);
});

test("a roam burns a load per dps member for each stop where it fought", () => {
  const supply = ammoFor(ROSTER, 100 * LOAD);
  const harness = buildOps({
    roster: ROSTER,
    ammo: supply.ammo,
    neighbours: (systemID) => [systemID + 1, systemID - 1],
    systemExists: () => true,
  });
  const created = harness.ops.create({ ...harness.base, type: "roam", stagingSystemID: SYSTEM_ID, roamLength: 3, jumpRange: 0 });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  harness.ops.callOp({ ...harness.base, opID });
  harness.clock.nowMs += 2 * MINUTE;
  harness.ops.advanceOp(CORP_ID, opID, harness.clock.nowMs);
  advanceTo(harness, opID, harness.clock.nowMs + 30 * MINUTE);
  const closed = finish(harness, opID);
  assert.equal(closed.data.report.endWhy, "Roam complete");
  assert.deepEqual(supply.calls.map((call) => call.unit), ["stop:0", "stop:1", "stop:2"]);
  assert.equal(supply.items.get(71).quantity, 100 * LOAD - 3 * 2 * LOAD);
});

test("a roam stop that met nothing burns nothing", () => {
  const supply = ammoFor(ROSTER, 100 * LOAD);
  const harness = buildOps({
    roster: ROSTER,
    ammo: supply.ammo,
    neighbours: (systemID) => [systemID + 1],
    // Nothing is met: the encounter roll is too high.
    createRandom: () => () => 0.99,
  });
  const created = harness.ops.create({ ...harness.base, type: "roam", stagingSystemID: SYSTEM_ID, roamLength: 2, jumpRange: 0 });
  const opID = created.data.op.opID;
  harness.ops.callOp({ ...harness.base, opID });
  harness.clock.nowMs += 2 * MINUTE;
  harness.ops.advanceOp(CORP_ID, opID, harness.clock.nowMs);
  advanceTo(harness, opID, harness.clock.nowMs + 30 * MINUTE);
  finish(harness, opID);
  assert.deepEqual(supply.calls, []);
});
