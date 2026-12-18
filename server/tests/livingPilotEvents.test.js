"use strict";

// Engine moments Living Universe pilots react to: lock/unlock on an NPC, landing, leaving,
// docking, undocking. Memory-only listeners, error-safe, zero cost without a listener.

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test, beforeEach } = require("node:test");

const events = require(path.join(__dirname, "../src/space/liveEvents/livingPilotEvents"));
const targeting = require(path.join(__dirname, "../src/space/runtime/scene/targeting"));

beforeEach(() => events.resetForTests());

const PLAYER_SHIP = () => ({ itemID: 1001, kind: "ship", session: { characterID: 91_000_001 } });
const NPC = () => ({ itemID: 2001, kind: "ship", npcEntityType: "npc", livingUniverseFlightID: "living_flight_9" });
const OTHER_PLAYER = () => ({ itemID: 3001, kind: "ship", session: { characterID: 91_000_002 } });

function fakeScene() {
  const byID = new Map();
  return {
    byID,
    getCurrentSimTimeMs: () => 5_000,
    allocateTargetSequence: () => 1,
    validateTargetLockRequest: () => ({ success: true, data: { targetingStats: { effectiveMaxLockedTargets: 8 } } }),
    getTargetsForEntity: () => [],
    getEntityByID: (id) => byID.get(id) || null,
    stopTargetedModuleEffects: () => {},
    notifyTargetEvent: () => {},
  };
}

test("registry: unknown events and non-functions are refused; unsubscribe works", () => {
  assert.throws(() => events.on("nope", () => {}), /Unknown/);
  assert.throws(() => events.on("npcTargeted", null), /function/);
  let n = 0;
  const off = events.on("playerDocked", () => { n += 1; });
  events.emit("playerDocked");
  off();
  events.emit("playerDocked");
  assert.equal(n, 1);
  assert.equal(events.emit("playerDocked"), 0, "no listener, no work");
});

test("registry: a throwing listener is skipped and the others still run", () => {
  let ran = 0;
  events.on("playerDocked", () => { throw new Error("boom"); });
  events.on("playerDocked", () => { ran += 1; });
  assert.equal(events.emit("playerDocked"), 1);
  assert.equal(ran, 1);
});

test("npcTargeted fires when a player's lock completes on an NPC, npcUntargeted when it is released", () => {
  const scene = fakeScene();
  const src = PLAYER_SHIP();
  const tgt = NPC();
  scene.byID.set(tgt.itemID, tgt);
  const seen = [];
  events.on("npcTargeted", (t, s, now) => seen.push(["t", t.itemID, s.itemID, now]));
  events.on("npcUntargeted", (t, s, now) => seen.push(["u", t.itemID, s.itemID, now]));
  const lock = targeting.finalizeTargetLock.call(scene, src, tgt, { nowMs: 7_000 });
  assert.equal(lock.success, true);
  targeting.removeLockedTarget.call(scene, src, tgt.itemID, { nowMs: 8_000 });
  assert.deepEqual(seen, [["t", 2001, 1001, 7_000], ["u", 2001, 1001, 8_000]]);
});

test("lock events ignore player-on-player locks and NPC-sourced locks", () => {
  const scene = fakeScene();
  const seen = [];
  events.on("npcTargeted", () => seen.push("t"));
  events.on("npcUntargeted", () => seen.push("u"));
  const p2 = OTHER_PLAYER();
  scene.byID.set(p2.itemID, p2);
  targeting.finalizeTargetLock.call(scene, PLAYER_SHIP(), p2, { nowMs: 1 });
  const npcSource = { itemID: 5, kind: "ship", npcEntityType: "npc" };
  const npcTarget = NPC();
  scene.byID.set(npcTarget.itemID, npcTarget);
  targeting.finalizeTargetLock.call(scene, npcSource, npcTarget, { nowMs: 1 });
  assert.deepEqual(seen, []);
});

test("player events only fire for a ship that has a session", () => {
  const seen = [];
  for (const name of ["playerLandedOnGrid", "playerLeftSystem", "playerEnteredSystem", "playerDocked", "playerUndocked"]) {
    events.on(name, (ship, ...rest) => seen.push([name, ship.itemID, ...rest]));
  }
  events.emitPlayerEvent("playerLandedOnGrid", PLAYER_SHIP(), 30000142, 10);
  events.emitPlayerEvent("playerLeftSystem", PLAYER_SHIP(), 30000142, 11);
  events.emitPlayerEvent("playerEnteredSystem", PLAYER_SHIP(), 30000142, 50013001, 11);
  events.emitPlayerEvent("playerDocked", PLAYER_SHIP(), 60000004, 30000142, 12);
  events.emitPlayerEvent("playerUndocked", PLAYER_SHIP(), 60000004, 30000142, 13);
  events.emitPlayerEvent("playerLandedOnGrid", NPC(), 30000142, 14);
  assert.deepEqual(seen, [
    ["playerLandedOnGrid", 1001, 30000142, 10],
    ["playerLeftSystem", 1001, 30000142, 11],
    ["playerEnteredSystem", 1001, 30000142, 50013001, 11],
    ["playerDocked", 1001, 60000004, 30000142, 12],
    ["playerUndocked", 1001, 60000004, 30000142, 13],
  ]);
});

test("the stock hooks are in place (landing, jump cloak end, leaving, dock, undock)", () => {
  const fs = require("fs");
  const read = (p) => fs.readFileSync(path.join(__dirname, "../src", p), "utf8");
  const count = (src, name) => (src.match(new RegExp(`"${name}"`, "g")) || []).length;
  // EveJS 261028.1 completes a warp in the scene's Evolve (handleWarpDropped), not in the tick.
  assert.equal(count(read("space/runtime/scene/evolve.js"), "playerLandedOnGrid"), 1);
  assert.equal(count(read("space/runtime/scene/cloaking.js"), "playerLandedOnGrid"), 1);
  assert.equal(count(read("space/runtime/scene/sessions.js"), "playerLeftSystem"), 1);
  assert.equal(count(read("space/runtime/scene/sessions.js"), "playerEnteredSystem"), 1);
  assert.equal(count(read("space/transitions.js"), "playerDocked"), 1);
  assert.equal(count(read("space/transitions.js"), "playerUndocked"), 1);
});

test("cost: with no listener a lock burst does no classification work; a throwing listener cannot break targeting", () => {
  const scene = fakeScene();
  const src = PLAYER_SHIP();
  // An NPC target whose classification fields are getters: any look at them is counted.
  let looks = 0;
  const tgt = { itemID: 2002, kind: "ship", session: undefined };
  Object.defineProperty(tgt, "npcEntityType", { get() { looks += 1; return "npc"; }, enumerable: true });
  scene.byID.set(tgt.itemID, tgt);
  for (let i = 0; i < 1000; i += 1) {
    targeting.finalizeTargetLock.call(scene, src, tgt, { nowMs: i });
    targeting.removeLockedTarget.call(scene, src, tgt.itemID, { nowMs: i });
  }
  assert.equal(looks, 0, "no listener: the target is never classified");

  events.on("npcTargeted", () => { throw new Error("bad listener"); });
  events.on("npcUntargeted", () => { throw new Error("bad listener"); });
  const lock = targeting.finalizeTargetLock.call(scene, src, tgt, { nowMs: 5 });
  assert.equal(lock.success, true);
  assert.equal(targeting.removeLockedTarget.call(scene, src, tgt.itemID, { nowMs: 6 }), true);
  assert.ok(looks > 0, "with a listener the target is classified once per event");
});
