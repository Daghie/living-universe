"use strict";

require("./helpers/testEnv")();

// b33 slice 4: the idle presence provider (members -> op-shaped records,
// on-grid time and ore per open window). Fakes only.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createIdlePresence } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpIdlePresence"));

const CORP = 98000001;
const SYSTEM = 30000144;
const BELT = 40009001;

function make({ enabled = true, rowExtra = {}, held = null } = {}) {
  const clock = { ms: 1_000_000 };
  const sessions = new Map();
  const wakes = { n: 0 };
  const member = { characterID: 2129000001, corporationID: CORP, state: "active", pilot: { characterName: "Idle Miner" } };
  const row = { characterID: member.characterID, serial: 7, pending: null, lastWindow: { activity: "mining", systemID: SYSTEM, beltID: BELT, shipTypeID: 32880, lost: false }, ...rowExtra };
  const presence = createIdlePresence({
    store: { listMembers: () => [member], getSimulation: () => row },
    getScene: (systemID) => (systemID === SYSTEM ? { sessions } : null),
    enabled: () => enabled,
    held: typeof held === "function" ? held : undefined,
    now: () => clock.ms,
    wake: () => { wakes.n += 1; },
  });
  return { presence, clock, sessions, wakes, row, member };
}

test("a member whose last window mined ore at a belt is listed there, as a staged miner", () => {
  const s = make();
  const ops = s.presence.listIdleOps();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].opID, `${CORP}-idle-${SYSTEM}`);
  assert.equal(ops[0].staging.beltID, BELT);
  assert.deepEqual(Object.keys(ops[0].attendees), ["2129000001"]);
  assert.equal(ops[0].attendees[2129000001].shipTypeID, 32880);
});

test("not listed: held in an op or trip, a pending window, a lost or non-mining last window, switch off", () => {
  assert.equal(make({ rowExtra: { hold: { ref: "op:1", kind: "op" } } }).presence.listIdleOps().length, 0);
  assert.equal(make({ rowExtra: { pending: { stage: "planned" } } }).presence.listIdleOps().length, 0);
  assert.equal(make({ rowExtra: { lastWindow: { activity: "ratting", systemID: SYSTEM, beltID: BELT, shipTypeID: 1 } } }).presence.listIdleOps().length, 0);
  assert.equal(make({ rowExtra: { lastWindow: { activity: "mining", systemID: SYSTEM, beltID: BELT, shipTypeID: 1, lost: true } } }).presence.listIdleOps().length, 0);
  assert.equal(make({ enabled: false }).presence.listIdleOps().length, 0, "switch off: nothing, byte for byte");
});

test("on-grid time accrues only while somebody is in the system, and the settle takes it once", () => {
  const s = make();
  s.presence.listIdleOps();
  s.clock.ms += 5000;
  s.presence.listIdleOps();
  assert.deepEqual(s.presence.take(2129000001, 7), { ms: 0, ore: [], beltID: 0, systemID: 0 }, "nobody watched: nothing to take");
  s.sessions.set(1, {});
  s.clock.ms += 5000;
  s.presence.listIdleOps();
  s.clock.ms += 5000;
  s.presence.listIdleOps();
  s.presence.creditOre(CORP, `${CORP}-idle-${SYSTEM}`, { 2129000001: { ore: [{ typeID: 1230, quantity: 40 }, { typeID: 1230, quantity: 10 }] } });
  assert.equal(s.presence.take(2129000001, 6).ms, 0, "another window's serial takes nothing");
  const taken = s.presence.take(2129000001, 7);
  assert.equal(taken.ms, 10000);
  assert.deepEqual(taken.ore, [{ typeID: 1230, quantity: 50 }]);
  assert.equal(taken.beltID, BELT, "the settle plans the belt it was seen at");
  assert.equal(s.presence.take(2129000001, 7).ms, 0, "taken once");
  assert.deepEqual(s.presence.take(2129000001, 7).ore, [], "its ore is taken once too");
});

test("a lost hull's visit is forgotten, and a closed window wakes the poll", () => {
  const s = make();
  s.presence.listIdleOps();
  s.sessions.set(1, {});
  s.clock.ms += 5000;
  s.presence.listIdleOps();
  s.presence.markLost(CORP, "x", 2129000001);
  assert.equal(s.presence.take(2129000001, 7).ms, 0);
  s.presence.windowClosed();
  assert.equal(s.wakes.n, 1);
});

test("ore of an older window is kept and paid once in the next window; its time is not", () => {
  const s = make();
  s.presence.listIdleOps();
  s.sessions.set(1, {});
  s.clock.ms += 5000;
  s.presence.listIdleOps();
  s.presence.creditOre(CORP, "x", { 2129000001: { ore: [{ typeID: 1230, quantity: 30 }] } });
  s.row.serial = 8;
  s.presence.windowClosed();
  s.clock.ms += 5000;
  s.presence.listIdleOps();
  const taken = s.presence.take(2129000001, 8);
  assert.deepEqual(taken.ore, [{ typeID: 1230, quantity: 30 }]);
  assert.equal(taken.ms, 5000, "only the time seen in window 8");
  assert.deepEqual(s.presence.take(2129000001, 8).ore, [], "paid once");
});

test("memberHeld releases the hull first, then drops the member from the idle list", () => {
  const s = make();
  const released = [];
  s.presence.setRelease((id) => released.push(id));
  assert.equal(s.presence.listIdleOps().length, 1);
  s.presence.memberHeld(2129000001);
  assert.deepEqual(released, [2129000001]);
  s.row.hold = { ref: "op:1", kind: "op" };
  assert.equal(s.presence.listIdleOps().length, 0);
});

test("73: a member sheltering from danger still spends its window on grid: time counts, no ore", () => {
  const heldCalls = [];
  const s = make({ held: (characterID, systemID) => {
    heldCalls.push([Number(characterID), Number(systemID)]);
    return true;
  } });
  s.presence.setLive(() => false);   // the hull is hidden
  s.presence.listIdleOps();
  s.sessions.set(1, {});
  s.clock.ms += 5000;
  s.presence.listIdleOps();
  const taken = s.presence.take(2129000001, 7);
  assert.equal(taken.ms, 5000, "hiding time is on-grid time");
  assert.deepEqual(taken.ore, [], "and it mined nothing");
  // X6 pin: the accounting asks held with the window's own system; a
  // one-argument call would record 0/NaN and go red.
  assert.deepEqual(heldCalls.map(([, systemID]) => systemID), [SYSTEM, SYSTEM],
    "every accounting ask names the window's system");
});

test("C-1: time is counted only for a member whose idle hull flies, never for a second belt or an unspawned member", () => {
  const s = make();
  const flying = new Set();
  s.presence.setLive((id) => flying.has(id));
  s.presence.listIdleOps();
  s.sessions.set(1, {});
  s.clock.ms += 5000;
  s.presence.listIdleOps();
  assert.equal(s.presence.take(2129000001, 7).ms, 0, "observed system, no hull: nothing accrues");
  s.presence.listIdleOps();
  flying.add(2129000001);
  s.clock.ms += 5000;
  s.presence.listIdleOps();
  assert.equal(s.presence.take(2129000001, 7).ms, 5000, "with a live hull it does");
});

test("N-1: ore delivered after the member left the list is still credited to its open entry", () => {
  const s = make();
  s.presence.listIdleOps();
  s.sessions.set(1, {});
  s.clock.ms += 5000;
  s.presence.listIdleOps();
  s.row.pending = { stage: "planned" };
  s.presence.windowClosed();
  s.presence.listIdleOps();
  s.presence.creditOre(CORP, "x", { 2129000001: { ore: [{ typeID: 1230, quantity: 5 }] } });
  assert.deepEqual(s.presence.take(2129000001, 7).ore, [{ typeID: 1230, quantity: 5 }]);
});
