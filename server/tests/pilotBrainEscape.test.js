"use strict";

// Pilot brain escape (self-preservation): the escape rules, the per-hull
// escape step against a fake scene, the event surface and the per-hull read.
// No server needed; the behaviour loop's hold is in pilotBrainLoop.test.js.

const assert = require("node:assert/strict");
const test = require("node:test");

const brain = require("../src/_secondary/pilotBrain/pilotBrain");

const { KIND, THRESHOLDS: T } = brain;

// ---- rules ----

test("danger: the tank nearly gone (shield tank: shield 20 %, armor 50 %; armor tank: armor 25 %), structure 75 % on any", () => {
  const at = (shield, armor, structure) => ({ shield, armor, structure });
  assert.equal(brain.escapeDanger(at(0.19, 1, 1), "shield", false), "shield");
  assert.equal(brain.escapeDanger(at(0.21, 1, 1), "shield", false), null);
  assert.equal(brain.escapeDanger(at(1, 0.49, 1), "shield", false), "armor");
  assert.equal(brain.escapeDanger(at(1, 0.5, 1), "shield", false), null);
  assert.equal(brain.escapeDanger(at(0, 0.24, 1), "armor", false), "armor");
  assert.equal(brain.escapeDanger(at(0, 0.26, 1), "armor", false), null, "an armor tank's empty shield is no reason");
  assert.equal(brain.escapeDanger(at(1, 1, 0.74), "armor", false), "structure");
  assert.equal(brain.escapeDanger(at(1, 1, 0.74), "shield", false), "structure");
  assert.equal(brain.escapeDanger(at(0, 0.1, 0.5), "shield", false), "structure", "structure is named first, then armor, then shield");
  assert.equal(brain.escapeDanger(at(0, 0.1, 1), "shield", false), "armor");
  assert.deepEqual(
    [T.escapeShieldTankShieldBelow, T.escapeShieldTankArmorBelow, T.escapeArmorTankArmorBelow, T.escapeStructureBelow, T.returnTankLayerAt],
    [0.2, 0.5, 0.25, 0.75, 0.7],
  );
});

test("danger: hysteresis on the tank layer, a tank hovering at its mark stays in danger until it is 10 points clear", () => {
  let was = false;
  const seen = [];
  // A shield tank whose booster holds its shield around 20 %.
  for (const shield of [0.22, 0.19, 0.21, 0.2, 0.25, 0.29, 0.31, 0.25, 0.21]) {
    was = Boolean(brain.escapeDanger({ shield, armor: 1, structure: 1 }, "shield", was));
    seen.push(was);
  }
  assert.deepEqual(seen, [false, true, true, true, true, true, false, false, false]);
  assert.equal(brain.escapeDanger({ shield: 0, armor: 0.3, structure: 1 }, "armor", true), "armor", "an armor tank clears at 35 %");
  assert.equal(brain.escapeDanger({ shield: 0, armor: 0.36, structure: 1 }, "armor", true), null);
  // Layers that only fall take no margin.
  assert.equal(brain.escapeDanger({ shield: 1, armor: 0.55, structure: 1 }, "shield", true), null);
  assert.equal(brain.escapeDanger({ shield: 1, armor: 1, structure: 0.8 }, "armor", true), null);
});

test("ready marks sit at or above every danger mark (plus the margin on the tank layer): a ready hull is never in danger", () => {
  for (const tank of ["shield", "armor"]) {
    const marks = brain.escapeMarks(tank);
    const tankLayer = tank === "shield" ? "shield" : "armor";
    assert.ok(T.returnTankLayerAt >= marks[tankLayer] + T.escapeClearMargin, tank);
    // The lowest layers recoveryOutcome calls ready, judged by the escape test even with the latch held.
    const lowest = { shield: tank === "shield" ? T.returnTankLayerAt : 0, armor: tank === "shield" ? marks.armor : T.returnTankLayerAt, structure: marks.structure };
    assert.equal(brain.recoveryOutcome({ layers: lowest, tankLayer: tank, armorRepair: true, shieldRegen: true }).outcome, "ready", tank);
    assert.equal(brain.escapeDanger(lowest, tank, false), null, tank);
    assert.equal(brain.escapeDanger(lowest, tank, true), null, tank + " with the latch held");
  }
});

test("can warp: not in warp or aligning, and the scene's own gate says not scrambled", () => {
  assert.equal(brain.escapeBlocker({ activeWarp: true, scrambled: false }), "in-warp");
  assert.equal(brain.escapeBlocker({ warpBound: true, scrambled: false }), "in-warp", "aligning or a warp order queued");
  assert.equal(brain.escapeBlocker({ scrambled: true }), "warp-scrambled");
  assert.equal(brain.escapeBlocker({ scrambled: null }), "scramble-unknown", "a scene that cannot tell: no escape");
  assert.equal(brain.escapeBlocker({ scrambled: false }), null);
});

test("recovery: ready when the tank is back with every layer at its mark; out when what it lost cannot come back", () => {
  const out = (state) => brain.recoveryOutcome(state);
  const layers = (shield, armor, structure = 1) => ({ shield, armor, structure });
  // Structure below 75 %: nothing repairs it, whatever the tank.
  assert.deepEqual(out({ layers: layers(1, 1, 0.74), tankLayer: "armor", armorRepair: true, shieldRegen: true }), { outcome: "out", reason: "structure" });
  assert.deepEqual(out({ layers: layers(1, 1, 0.74), tankLayer: "shield", armorRepair: true, shieldRegen: true }), { outcome: "out", reason: "structure" });
  // Shield tank, the common case: left with its shield gone, recharges, ready at 70 %.
  assert.deepEqual(out({ layers: layers(0.1, 1), tankLayer: "shield", shieldRegen: true }), { outcome: null, reason: null });
  assert.deepEqual(out({ layers: layers(0.69, 0.5, 0.75), tankLayer: "shield", shieldRegen: true }), { outcome: null, reason: null });
  assert.deepEqual(out({ layers: layers(0.7, 0.5, 0.75), tankLayer: "shield", shieldRegen: true }), { outcome: "ready", reason: "recovered" });
  assert.deepEqual(out({ layers: layers(0.75, 0.7), tankLayer: "shield", shieldRegen: true, armorFalling: true }), { outcome: null, reason: null }, "armor still falling");
  // Shield tank: armor below 50 % with no armor repairer is out; with one it waits.
  assert.deepEqual(out({ layers: layers(1, 0.45), tankLayer: "shield", shieldRegen: true }), { outcome: "out", reason: "armor" });
  assert.deepEqual(out({ layers: layers(1, 0.45), tankLayer: "shield", shieldRegen: true, armorRepair: true }), { outcome: null, reason: null });
  assert.deepEqual(out({ layers: layers(0.4, 1), tankLayer: "shield", shieldRegen: false }), { outcome: "out", reason: "shield" });
  // Armor tank: needs its repairer; ready at 70 % armor.
  assert.deepEqual(out({ layers: layers(0, 0.15), tankLayer: "armor", armorRepair: true, recoveringMs: 1_000 }), { outcome: null, reason: null });
  assert.deepEqual(out({ layers: layers(0, 0.69), tankLayer: "armor", armorRepair: true }), { outcome: null, reason: null });
  assert.deepEqual(out({ layers: layers(0, 0.7, 0.75), tankLayer: "armor", armorRepair: true }), { outcome: "ready", reason: "recovered" });
  assert.deepEqual(out({ layers: layers(1, 0.9), tankLayer: "armor", armorRepair: false }), { outcome: "out", reason: "armor" }, "no repairer the capacitor can run");
  // Waiting has an end.
  assert.deepEqual(out({ layers: layers(1, 0.4), tankLayer: "armor", armorRepair: true, recoveringMs: T.recoverMaxMs }), { outcome: "out", reason: "timeout" });
});

test("escape point: one grid box straight away from the threat, else straight ahead", () => {
  const point = brain.escapePoint({ x: 100, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, 1_000);
  assert.deepEqual(point, { x: 1_100, y: 0, z: 0 });
  assert.deepEqual(brain.escapePoint({ x: 0, y: 0, z: 0 }, null, { x: 0, y: 2, z: 0 }, 1_000), { x: 0, y: 1_000, z: 0 });
  assert.deepEqual(brain.escapePoint({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, null, 1_000), { x: 1_000, y: 0, z: 0 });
  assert.equal(T.escapeWarpMeters, 7_864_320);
});

// ---- the driver against a fake scene ----

const TYPES = {
  101: { kind: KIND.ARMOR_REPAIR, effectName: "armorRepair", fueled: false, capNeed: 40 },
  102: { kind: KIND.MICROWARPDRIVE, effectName: "moduleBonusMicrowarpdrive", fueled: false, capNeed: 50 },
  106: { kind: KIND.SHIELD_BOOST, effectName: "shieldBoosting", fueled: false, capNeed: 30 },
};
const fit = (...typeIDs) => typeIDs.map((typeID, index) => ({ itemID: 800001 + index, typeID, locationID: 900001 }));
const ESCAPE = { behaviorProfile: { allowEscape: true, useChasePropulsion: true } };

function world({ typeIDs = [101], armor = 1, shield = 1, structure = 1, operatorKind = "test_op" } = {}) {
  const core = { settings: { pilotBrainEnabled: true } };
  const driver = brain.createPilotBrain({
    enabled: () => core.settings.pilotBrainEnabled !== false,
    fittedModules: (entity) => entity.fittedItems,
    describeFittedModule: (item) => TYPES[item.typeID] || null,
    loadedChargeQuantity: () => 0,
    capacitor: () => ({ ratio: 1, amount: 1000, capacity: 1000 }),
    maxLayers: () => ({ shield: 1000, armor: 2000 }),
    log: { warn: () => {}, info: () => {}, debug: () => {} },
  });
  const entity = {
    itemID: 900001, kind: "ship", nativeNpc: true, npcDoctrineID: "test_doctrine", operatorKind, pilotBrainHull: true,
    operatorID: "op-1",
    mode: "STOP", effectStamp: 0,
    position: { x: 100_000, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 },
    shieldRechargeRate: 600_000, shieldCapacity: 1000,
    conditionState: { shieldCharge: shield, armorDamage: 1 - armor, damage: 1 - structure },
    activeModuleEffects: new Map(),
    fittedItems: fit(...typeIDs),
  };
  const attacker = { itemID: 5, position: { x: 0, y: 0, z: 0 } };
  const calls = [];
  const present = new Map([[entity.itemID, entity], [attacker.itemID, attacker]]);
  const scene = {
    scrambled: false,
    warpAnswer: { success: true },
    getEntityByID: (id) => present.get(id) || null,
    isShipWarpScrambled: (ship) => { calls.push(["scrambleCheck", ship.itemID]); return scene.scrambled; },
    hasQueuedWarpOrder: () => false,
    stopShipEntity: (ship, options) => {
      calls.push(["stopShip", ship.itemID, options && options.reason]);
      ship.mode = "STOP";
      ship.effectStamp = 0;
      return true;
    },
    warpDynamicEntityToPoint: (ship, point) => {
      calls.push(["warp", ship.itemID, point]);
      return scene.warpAnswer;
    },
    activateGenericModule: (_s, item, effectName) => {
      calls.push(["activateGeneric", item.itemID, effectName]);
      entity.activeModuleEffects.set(item.itemID, { moduleID: item.itemID, deactivateAtMs: 0 });
      return { success: true };
    },
    activatePropulsionModule: (_s, item) => {
      calls.push(["activatePropulsion", item.itemID]);
      entity.activeModuleEffects.set(item.itemID, { moduleID: item.itemID, deactivateAtMs: 0 });
      return { success: true };
    },
    deactivateGenericModule: (_s, moduleID) => { calls.push(["deactivateGeneric", moduleID]); entity.activeModuleEffects.delete(moduleID); return { success: true }; },
    deactivatePropulsionModule: (_s, moduleID) => { calls.push(["deactivatePropulsion", moduleID]); entity.activeModuleEffects.delete(moduleID); return { success: true }; },
  };
  const controller = { entityID: entity.itemID, lastAggressedAtMs: 0, lastAggressorID: attacker.itemID, nextThinkAtMs: 99_999 };
  const events = [];
  const setLayers = (next) => {
    const c = entity.conditionState;
    if (next.shield !== undefined) c.shieldCharge = next.shield;
    if (next.armor !== undefined) c.armorDamage = 1 - next.armor;
    if (next.structure !== undefined) c.damage = 1 - next.structure;
  };
  const tick = (nowMs, context = ESCAPE) => driver.tick(scene, entity, controller, nowMs, context);
  return { core, driver, entity, attacker, scene, calls, controller, events, setLayers, tick, present };
}

function setup(options) {
  brain.resetForTests();
  brain.enable("test_op");
  brain.setEscapeDeliveryForTests((job) => job());
  const w = world(options);
  brain.onEscapeEvent("test_op", (event) => w.events.push(event));
  return w;
}

// Shot at: in a fight now.
const shot = (w, nowMs) => { w.controller.lastAggressedAtMs = nowMs; };

test("leave: an allowEscape hull about to die in a fight warps one grid box away from its attacker", () => {
  const w = setup({ armor: 0.15 });
  shot(w, 1_000);
  w.tick(1_000);
  const warp = w.calls.find((call) => call[0] === "warp");
  assert.ok(warp, "warp ordered");
  assert.deepEqual(warp[2], { x: 100_000 + T.escapeWarpMeters, y: 0, z: 0 }, "straight away from the attacker");
  assert.equal(w.controller.nextThinkAtMs, 0, "the hold's think comes at once");
  assert.equal(w.events.length, 1);
  const event = w.events[0];
  assert.equal(event.type, "escaping");
  assert.equal(event.entityID, 900001);
  assert.equal(event.operatorKind, "test_op");
  assert.equal(event.operatorID, "op-1");
  assert.equal(event.reason, "armor");
  assert.equal(event.hp.shield, 1);
  assert.ok(Math.abs(event.hp.armor - 0.15) < 1e-9);
  assert.equal(event.hp.structure, 1);
  assert.equal(event.atMs, 1_000);
  // Plain data only: nothing in the event can keep a hull alive.
  for (const value of Object.values(event)) assert.ok(value === null || typeof value !== "object" || value === event.hp);
  const state = brain.escapeState(900001);
  assert.equal(state.phase, "leaving");
  assert.equal(state.reason, "armor");
  assert.equal(state.operatorID, "op-1");
  assert.equal(w.driver.escapeHold(w.entity, ESCAPE.behaviorProfile), "leaving");
  assert.equal(brain.getStats().escapes, 1);
  assert.equal(brain.getStats().escaping, 1);
  // The tank kept running: the repairer started for the damaged armor.
  assert.ok(w.calls.some((call) => call[0] === "activateGeneric" && call[1] === 800001));
  brain.resetForTests();
});

test("leave: never without the owner's allowEscape flag, out of a fight, scrambled, in warp, or when the scene cannot tell", () => {
  const cases = [
    ["no flag", (w) => w.tick(1_000, { behaviorProfile: { useChasePropulsion: true } })],
    ["flag false", (w) => w.tick(1_000, { behaviorProfile: { allowEscape: false } })],
    ["not in a fight", (w) => { w.controller.lastAggressedAtMs = 0; w.tick(1_000); }],
    ["scrambled", (w) => { w.scene.scrambled = true; w.tick(1_000); }],
    ["aligning", (w) => { w.entity.mode = "WARP"; w.entity.effectStamp = -1; w.tick(1_000); }],
    ["in warp", (w) => { w.entity.mode = "WARP"; w.entity.effectStamp = 5; w.tick(1_000, { ...ESCAPE, inWarp: true }); }],
    ["scene cannot tell", (w) => { delete w.scene.isShipWarpScrambled; w.tick(1_000); }],
    ["not a brain hull", (w) => { w.entity.operatorKind = "stock_rat"; w.tick(1_000); }],
  ];
  for (const [name, run] of cases) {
    const w = setup({ armor: 0.1 });
    shot(w, 1_000);
    run(w);
    assert.equal(w.calls.filter((call) => call[0] === "warp").length, 0, name);
    assert.equal(brain.escapeState(900001), null, name);
    assert.equal(w.events.length, 0, name);
  }
  // Damage in this think (no aggression record) is a fight too.
  const w = setup({ armor: 0.3 });
  w.tick(1_000);
  w.setLayers({ armor: 0.1 });
  w.tick(2_000);
  assert.equal(w.calls.filter((call) => call[0] === "warp").length, 1, "lost HP since the last think");
  brain.resetForTests();
});

test("a brain hull with no brain modules and no allowEscape does no per-think work; with the flag it can still escape", () => {
  const w = setup({ typeIDs: [], armor: 0.1 });
  let capacitorReads = 0;
  const driver = brain.createPilotBrain({
    enabled: () => w.core.settings.pilotBrainEnabled !== false,
    fittedModules: (entity) => entity.fittedItems,
    describeFittedModule: () => null,
    loadedChargeQuantity: () => 0,
    capacitor: () => { capacitorReads += 1; return { ratio: 1, amount: 1000, capacity: 1000 }; },
    log: { warn: () => {}, debug: () => {} },
  });
  shot(w, 1_000);
  assert.equal(driver.tick(w.scene, w.entity, w.controller, 1_000, { behaviorProfile: { useChasePropulsion: true } }), null);
  assert.equal(capacitorReads, 0, "no capacitor read");
  assert.equal(w.controller.luFleetCorePilotBrain, undefined, "no memory kept");
  driver.tick(w.scene, w.entity, w.controller, 2_000, ESCAPE);
  assert.equal(w.calls.filter((call) => call[0] === "warp").length, 1, "the flag alone is enough to escape");
  brain.resetForTests();
});

test("leave: the scramble check is asked only when the hull would leave", () => {
  const w = setup({ armor: 1 });
  shot(w, 1_000);
  w.tick(1_000);
  assert.equal(w.calls.filter((call) => call[0] === "scrambleCheck").length, 0);
  brain.resetForTests();
});

test("leave: a refused warp is retried after the retry delay, with no event", () => {
  const w = setup({ armor: 0.1 });
  w.scene.warpAnswer = { success: false, errorMsg: "WARP_DISTANCE_TOO_CLOSE" };
  shot(w, 1_000);
  w.tick(1_000);
  shot(w, 2_000);
  w.tick(2_000);
  assert.equal(w.calls.filter((call) => call[0] === "warp").length, 1, "not before the retry delay");
  w.scene.warpAnswer = { success: true };
  shot(w, 1_000 + T.escapeRetryMs);
  w.tick(1_000 + T.escapeRetryMs);
  assert.equal(w.calls.filter((call) => call[0] === "warp").length, 2);
  assert.deepEqual(w.events.map((e) => e.type), ["escaping"]);
  brain.resetForTests();
});

test("warp phases: aligning, in warp, landed; propulsion stays off while escaping", () => {
  const w = setup({ typeIDs: [101, 102], armor: 0.1 });
  shot(w, 1_000);
  w.tick(1_000);
  assert.equal(w.calls.filter((call) => call[0] === "activatePropulsion").length, 0, "no propulsion for an escaping hull");
  // Aligning: WARP mode, effectStamp -1.
  w.entity.mode = "WARP";
  w.entity.effectStamp = -1;
  w.tick(2_000);
  assert.equal(brain.escapeState(900001).phase, "leaving");
  // In warp proper.
  w.entity.effectStamp = 7;
  w.tick(5_000, { ...ESCAPE, inWarp: true });
  assert.equal(brain.escapeState(900001).phase, "leaving");
  // Landed.
  w.entity.mode = "STOP";
  w.entity.position = { x: 100_000 + T.escapeWarpMeters, y: 0, z: 0 };
  w.tick(9_000);
  const state = brain.escapeState(900001);
  assert.equal(state.phase, "recovering");
  assert.equal(state.landedAtMs, 9_000);
  assert.equal(w.driver.escapeHold(w.entity, ESCAPE.behaviorProfile), "safe");
  assert.equal(w.calls.filter((call) => call[0] === "activatePropulsion").length, 0);
  brain.resetForTests();
});

test("warp phases: a think that missed the warp still sees the hull landed far away", () => {
  const w = setup({ armor: 0.1 });
  shot(w, 1_000);
  w.tick(1_000);
  w.entity.position = { x: 100_000 + T.escapeWarpMeters, y: 0, z: 0 };
  w.tick(20_000);
  assert.equal(brain.escapeState(900001).phase, "recovering");
  brain.resetForTests();
});

test("aborted: an align that was stopped (scram, bubble) ends the escape and backs off", () => {
  const w = setup({ armor: 0.1 });
  shot(w, 1_000);
  w.tick(1_000);
  // Never reached WARP mode; the grace covers the order applying at the next Destiny tick.
  w.tick(1_000 + T.escapeAlignGraceMs - 1);
  assert.equal(brain.escapeState(900001).phase, "leaving");
  w.scene.scrambled = true;
  w.tick(1_000 + T.escapeAlignGraceMs);
  assert.equal(brain.escapeState(900001), null);
  assert.deepEqual(w.events.map((e) => [e.type, e.reason]), [["escaping", "armor"], ["aborted", "warp-scrambled"]]);
  assert.equal(w.driver.escapeHold(w.entity, ESCAPE.behaviorProfile), null, "the stock think runs again");
  assert.equal(brain.getStats().escapeAborts, 1);
  // Unscrambled at once: still waits the retry delay.
  w.scene.scrambled = false;
  shot(w, 5_000);
  w.tick(5_000);
  assert.equal(w.calls.filter((call) => call[0] === "warp").length, 1);
  // An align that never ends gives up too.
  const v = setup({ armor: 0.1 });
  shot(v, 1_000);
  v.tick(1_000);
  v.entity.mode = "WARP";
  v.entity.effectStamp = -1;
  v.tick(1_000 + T.escapeLeaveTimeoutMs + 1);
  assert.deepEqual(v.events.map((e) => [e.type, e.reason]), [["escaping", "armor"], ["aborted", "timeout"]]);
  assert.deepEqual(v.calls.filter((call) => call[0] === "stopShip"), [["stopShip", 900001, "escapeAborted"]], "the align is cancelled");
  assert.equal(v.entity.mode, "STOP", "on grid, not warping");
  assert.equal(v.driver.escapeHold(v.entity, ESCAPE.behaviorProfile), null, "under its stock think");
  // A stopped align needs no stop of its own.
  assert.deepEqual(w.calls.filter((call) => call[0] === "stopShip"), []);
  // A hull in warp proper is never aborted: it lands and the escape goes on.
  const u = setup({ armor: 0.1 });
  shot(u, 1_000);
  u.tick(1_000);
  u.entity.mode = "WARP";
  u.entity.effectStamp = 9;
  u.tick(1_000 + T.escapeLeaveTimeoutMs + 1, { ...ESCAPE, inWarp: true });
  assert.equal(brain.escapeState(900001).phase, "leaving");
  assert.deepEqual(u.calls.filter((call) => call[0] === "stopShip"), []);
  assert.deepEqual(u.events.map((e) => e.type), ["escaping"]);
  brain.resetForTests();
});

function landed(w, nowMs = 9_000) {
  w.entity.mode = "WARP";
  w.entity.effectStamp = 3;
  w.tick(nowMs - 4_000, { ...ESCAPE, inWarp: true });
  w.entity.mode = "STOP";
  w.entity.position = { x: 100_000 + T.escapeWarpMeters, y: 0, z: 0 };
  w.tick(nowMs);
}

test("recover: an armor tank with its repairer reports ready to return at 70 % armor", () => {
  const w = setup({ typeIDs: [101], armor: 0.15 });
  shot(w, 1_000);
  w.tick(1_000);
  landed(w);
  assert.equal(brain.escapeState(900001).phase, "recovering");
  w.setLayers({ armor: 0.5 });
  w.tick(20_000);
  assert.equal(brain.escapeState(900001).phase, "recovering");
  w.setLayers({ armor: 0.72 });
  w.tick(30_000);
  const state = brain.escapeState(900001);
  assert.equal(state.phase, "ready");
  assert.equal(state.outcome, "recovered");
  assert.deepEqual(w.events.map((e) => e.type), ["escaping", "ready"]);
  assert.ok(Math.abs(w.events[1].hp.armor - 0.72) < 1e-9);
  assert.equal(brain.getStats().returns, 1);
  // Reported once; still held until the owner says otherwise.
  w.tick(31_000);
  assert.equal(w.events.length, 2);
  assert.equal(w.driver.escapeHold(w.entity, ESCAPE.behaviorProfile), "safe");
  assert.equal(brain.release(900001), true);
  assert.equal(brain.escapeState(900001), null);
  assert.equal(w.driver.escapeHold(w.entity, ESCAPE.behaviorProfile), null);
  assert.equal(brain.release(900001), false);
  brain.resetForTests();
});

test("recover: a shield tank leaves with its shield nearly gone, recharges, is ready, and once released does not flee again until it is hurt again", () => {
  const w = setup({ typeIDs: [106], shield: 0.15, armor: 1 });
  shot(w, 1_000);
  w.tick(1_000);
  assert.deepEqual(w.events.map((e) => [e.type, e.reason]), [["escaping", "shield"]]);
  landed(w);
  assert.equal(brain.escapeState(900001).phase, "recovering");
  w.setLayers({ shield: 0.72 });
  w.tick(20_000);
  assert.equal(brain.escapeState(900001).phase, "ready");
  brain.release(900001);
  // Back in the fight: a target, freshly aggressed, at the layers it was ready with.
  const fight = { ...ESCAPE, target: w.attacker };
  for (const now of [21_000, 22_000, 23_000]) {
    shot(w, now);
    w.tick(now, fight);
  }
  assert.equal(w.calls.filter((call) => call[0] === "warp").length, 1, "no new escape without new damage");
  w.setLayers({ shield: 0.15 });
  shot(w, 24_000);
  w.tick(24_000, fight);
  assert.equal(w.calls.filter((call) => call[0] === "warp").length, 2, "its tank gone again: it leaves again");
  brain.resetForTests();
});

test("claim timeout: a ready or out hull nobody releases is handed back to its stock think, with a final unclaimed event", () => {
  for (const [options, phase] of [[{ typeIDs: [101], armor: 0.15 }, "recovering"], [{ typeIDs: [106], shield: 0, armor: 0.45 }, "out"]]) {
    const w = setup(options);
    shot(w, 1_000);
    w.tick(1_000);
    landed(w);
    assert.equal(brain.escapeState(900001).phase, phase);
    if (phase === "recovering") {
      w.setLayers({ armor: 0.75 });
      w.tick(10_000);
    }
    const reported = brain.escapeState(900001);
    assert.ok(reported.phase === "ready" || reported.phase === "out");
    const at = reported.reportedAtMs;
    w.tick(at + T.claimTimeoutMs - 1);
    assert.equal(w.driver.escapeHold(w.entity, ESCAPE.behaviorProfile), "safe", "still held just before the timeout");
    w.tick(at + T.claimTimeoutMs);
    assert.equal(brain.escapeState(900001), null);
    assert.equal(w.driver.escapeHold(w.entity, ESCAPE.behaviorProfile), null, "its stock think runs again");
    const types = w.events.map((e) => e.type);
    assert.deepEqual(types, ["escaping", reported.phase, "unclaimed"]);
    assert.equal(w.events[2].reason, reported.phase);
    // Nothing more: release or a pause after it sends no second final event.
    assert.equal(brain.release(900001), false);
    w.driver.standDown(900001, "controller-paused");
    assert.equal(w.events.length, 3);
    assert.equal(brain.getStats().unclaimed, 1);
  }
  assert.equal(T.claimTimeoutMs, 300_000);
  brain.resetForTests();
});

test("recover: a shield tank whose armor fell with no armor repairer is out of the fight", () => {
  const w = setup({ typeIDs: [106], shield: 0, armor: 0.45 });
  shot(w, 1_000);
  w.tick(1_000);
  assert.equal(w.events[0].reason, "armor");
  landed(w);
  assert.equal(brain.escapeState(900001).phase, "out");
  assert.deepEqual(w.events.map((e) => [e.type, e.reason]), [["escaping", "armor"], ["out", "armor"]]);
  assert.equal(brain.getStats().outs, 1);
  brain.resetForTests();
});

test("recover: structure damage is out of the fight; a dual-repaired hull with more armor uses the armor tank marks", () => {
  const w = setup({ typeIDs: [106], shield: 0.1, armor: 1, structure: 0.7 });
  // Structure: out, nothing repairs it.
  shot(w, 1_000);
  w.tick(1_000);
  landed(w);
  assert.deepEqual(w.events.map((e) => [e.type, e.reason]), [["escaping", "structure"], ["out", "structure"]]);

  const v = setup({ typeIDs: [106, 101], shield: 0, armor: 0.45 });
  // Dual repaired, more armor HP: the armor tank rule applies (20 %), so 45 % is no danger.
  shot(v, 1_000);
  v.tick(1_000);
  assert.equal(v.events.length, 0);
  brain.resetForTests();
});

test("recover: a shield tank waits for its armor to stop falling before it is ready", () => {
  // A shield tank escapes at 49 % armor; a teammate's remote repair brings its
  // armor back above 60 % before it lands, and its shield recharges.
  const w = setup({ typeIDs: [106], shield: 0.05, armor: 0.49 });
  shot(w, 1_000);
  w.tick(1_000);
  w.setLayers({ armor: 0.7, shield: 0.5 });
  landed(w);
  assert.equal(brain.escapeState(900001).phase, "recovering", "shield still recharging");
  w.setLayers({ armor: 0.68, shield: 0.8 });
  w.tick(10_000);
  assert.equal(brain.escapeState(900001).phase, "recovering", "armor fell since the last think");
  w.tick(11_000);
  assert.equal(brain.escapeState(900001).phase, "ready", "steady now");
  assert.deepEqual(w.events.map((e) => [e.type, e.reason]), [["escaping", "armor"], ["ready", "recovered"]]);
  brain.resetForTests();
});

test("relocate: a recovering hull shot at its safe spot moves on within the same escape (one escaping event)", () => {
  const w = setup({ typeIDs: [101], armor: 0.15 });
  shot(w, 1_000);
  w.tick(1_000);
  landed(w);
  w.tick(10_000);
  assert.equal(w.calls.filter((call) => call[0] === "warp").length, 1, "the old aggression is not a new fight");
  const startedAtMs = brain.escapeState(900001).startedAtMs;
  w.setLayers({ armor: 0.1 });
  w.tick(11_000);
  assert.equal(w.calls.filter((call) => call[0] === "warp").length, 2, "warped on");
  let state = brain.escapeState(900001);
  assert.equal(state.phase, "leaving");
  assert.equal(state.relocations, 1);
  assert.equal(state.reason, "armor");
  assert.deepEqual(w.events.map((e) => e.type), ["escaping"], "no second escaping event");
  assert.equal(brain.getStats().escapes, 1);
  // Lands again and recovers: one ready for the one escape.
  w.entity.mode = "WARP";
  w.entity.effectStamp = 4;
  w.tick(12_000, { ...ESCAPE, inWarp: true });
  w.entity.mode = "STOP";
  w.entity.position = { x: 100_000 + 2 * T.escapeWarpMeters, y: 0, z: 0 };
  w.tick(16_000);
  state = brain.escapeState(900001);
  assert.equal(state.phase, "recovering");
  assert.equal(state.landedAtMs, 16_000);
  assert.equal(state.startedAtMs, startedAtMs, "the escape keeps its start");
  w.setLayers({ armor: 0.8 });
  w.tick(17_000);
  brain.release(900001);
  assert.deepEqual(w.events.map((e) => e.type), ["escaping", "ready", "ended"]);
  brain.resetForTests();
});

test("relocate: a hull already reported ready or out stays put when shot (its owner's call; the claim timeout bounds it)", () => {
  const w = setup({ typeIDs: [106], shield: 0, armor: 0.45 });
  shot(w, 1_000);
  w.tick(1_000);
  landed(w);
  assert.equal(brain.escapeState(900001).phase, "out");
  w.setLayers({ armor: 0.3 });
  w.tick(10_000);
  assert.equal(w.calls.filter((call) => call[0] === "warp").length, 1);
  assert.equal(brain.escapeState(900001).phase, "out");
  brain.resetForTests();
});

test("no stale state, and one final event: released, withdrawn flag, paused, kind disabled, setting off, left the scene, destroyed", () => {
  const start = () => {
    const w = setup({ armor: 0.1 });
    shot(w, 1_000);
    w.tick(1_000);
    assert.equal(brain.escapeState(900001).phase, "leaving");
    return w;
  };
  const ends = (w, reason, label) => {
    assert.equal(brain.escapeState(900001), null, label);
    // Anything more asks again: no second final event.
    brain.escapeState(900001);
    w.driver.escapeHold(w.entity, ESCAPE.behaviorProfile);
    w.driver.standDown(900001, "controller-paused");
    assert.deepEqual(w.events.map((e) => [e.type, e.reason]), [["escaping", "armor"], ["ended", reason]], label);
    assert.equal(w.events[1].entityID, 900001);
    assert.ok(Math.abs(w.events[1].hp.armor - 0.1) < 1e-9, "last known HP");
  };
  let w = start();
  assert.equal(brain.release(900001), true);
  ends(w, "released", "released by the owner");
  // The owner gives the hull a profile without allowEscape (a direct order).
  w = start();
  assert.equal(w.driver.escapeHold(w.entity, () => ({ allowEscape: false })), null);
  ends(w, "flag-withdrawn", "hold check");
  w = start();
  w.tick(2_000, { behaviorProfile: {} });
  ends(w, "flag-withdrawn", "the brain's own tick drops it too");
  // Paused: the scheduler's skip stands it down.
  w = start();
  w.driver.standDown(900001, "controller-paused");
  ends(w, "paused", "paused");
  // Kind disabled.
  w = start();
  brain.disable("test_op");
  ends(w, "disabled", "disabled");
  // Setting off: no longer a brain hull.
  w = start();
  w.core.settings.pilotBrainEnabled = false;
  assert.equal(w.driver.escapeHold(w.entity, ESCAPE.behaviorProfile), null);
  ends(w, "left-care", "setting off");
  // Gone from its scene (despawned) mid-escape.
  w = start();
  w.present.delete(900001);
  ends(w, "left-scene", "despawned");
  assert.equal(brain.getStats().escaping, 0);
  // Destroyed: gone with no structure left.
  w = start();
  w.setLayers({ structure: 0 });
  w.present.delete(900001);
  ends(w, "destroyed", "destroyed");
  // A new hull reusing the itemID is not the escaping one.
  w = start();
  const twin = { ...w.entity };
  w.present.set(900001, twin);
  assert.equal(w.driver.escapeHold(twin, ESCAPE.behaviorProfile), null);
  assert.equal(brain.escapeState(900001), null);
  assert.deepEqual(w.events.map((e) => [e.type, e.reason]), [["escaping", "armor"], ["ended", "left-scene"]]);
  // Every end reason is one the contract lists.
  for (const reason of ["released", "flag-withdrawn", "paused", "disabled", "left-care", "left-scene", "destroyed"]) {
    assert.ok(brain.ESCAPE_END_REASONS.includes(reason), reason);
  }
  brain.resetForTests();
});

test("events: per kind, safe when a listener throws, unsubscribe, delivered after the think by default", async () => {
  brain.resetForTests();
  brain.enable("test_op");
  brain.enable("other_op");
  const w = world({ armor: 0.1 });
  const seen = [];
  const others = [];
  const offThrower = brain.onEscapeEvent("test_op", () => { throw new Error("listener bug"); });
  brain.onEscapeEvent("test_op", (event) => seen.push(event.type));
  brain.onEscapeEvent("other_op", (event) => others.push(event.type));
  assert.throws(() => brain.onEscapeEvent("test_op", null), /PILOT_BRAIN_LISTENER_REQUIRED/);
  assert.throws(() => brain.onEscapeEvent("", () => {}), /PILOT_BRAIN_KIND_REQUIRED/);
  shot(w, 1_000);
  assert.doesNotThrow(() => w.tick(1_000));
  assert.deepEqual(seen, [], "not inside the think");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, ["escaping"]);
  assert.deepEqual(others, [], "another kind hears nothing");
  assert.equal(brain.getStats().listenerErrors, 1);
  assert.equal(offThrower(), true);
  assert.equal(offThrower(), false);
  brain.resetForTests();
});
