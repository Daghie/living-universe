"use strict";

require("./helpers/testEnv")();

// Ways a live op hull could end up a grid away with nobody responsible for
// it, and the rules that stop them (playerCorporations/playerCorpCombatSquads.js escape,
// playerCorporations/playerCorpCombatControl.js rejoinFromEscape).

const test = require("node:test");
const assert = require("node:assert/strict");

const { escapeFor, fakeCore } = require("./helpers/playerCorp/escapeCore");
const { A, B, C, OP_ID, engaged, grid } = require("./helpers/playerCorp/opGrid");

const FAR = { x: 7_864_320, y: 0, z: 0 };

function shipOf(world, entityID) {
  return world.squads.describe(world.op).ships.find((ship) => ship.entityID === entityID);
}

// --- 1a: dropped while still in warp ---

test("a hull dropped mid-warp stays out of the fleet until it lands, then warps back", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.entities.get(hull).mode = "WARP";
  world.op.escape = false; // the CEO switches it off while the hull is in warp
  world.poll();
  assert.ok(world.core.released.includes(hull));
  assert.equal(shipOf(world, hull).escape, "landing");
  world.writes.length = 0;
  world.tick(3);
  assert.equal(world.writes.some((write) => write.id === hull), false, "not ordered as a fleet hull while in warp");
  world.land(hull, FAR);
  world.tick(1);
  assert.ok(world.warps.some((warp) => warp.entityID === hull), "warps back once landed");
});

test("an escape that ends (paused) while the hull is in warp waits for it to land", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.entities.get(hull).mode = "WARP";
  world.core.states.delete(hull);
  world.core.emit({ type: "ended", entityID: hull, operatorID: OP_ID, reason: "paused" });
  assert.equal(shipOf(world, hull).escape, "landing");
  world.land(hull, FAR);
  world.tick(2);
  assert.ok(world.warps.some((warp) => warp.entityID === hull));
});

// --- 1b: the stray safety net ---

test("a hull far from the fleet under no order is brought back by the poll, logged once", () => {
  const warnings = [];
  const world = grid({ log: { warn: (line) => warnings.push(line), info: () => {} } });
  engaged(world);
  const hull = world.hullOf(B);
  world.entities.get(hull).position = { x: 5_000_000, y: 0, z: 0 };
  world.poll();
  world.tick(1);
  assert.ok(world.warps.some((warp) => warp.entityID === hull), "rejoin warp");
  assert.equal(shipOf(world, hull).escape, "rejoining");
  world.poll();
  assert.equal(warnings.filter((line) => /from its fleet under no order/.test(line)).length, 1, warnings.join(" | "));
});

test("a hull within formation distance is no stray", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(B);
  world.entities.get(hull).position = { x: 200_000, y: 0, z: 0 };
  world.poll();
  assert.equal(world.warps.length, 0);
});

// --- 2: an order refused for an away hull leaves it away ---

test("a CEO order that is skipped for an escaping hull does not release it", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  const result = world.squads.shipOrder(world.op, { order: "assist", ships: [hull], targetID: 424242 });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.skippedIDs, [hull]);
  assert.equal(world.core.released.includes(hull), false);
  assert.equal(shipOf(world, hull).escape, "leaving");
});

// --- 3: a CEO order clears the escape rejoin ---

test("a CEO order to a rejoining hull makes it an ordinary held hull", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.land(hull, FAR);
  world.core.states.set(hull, { phase: "ready" });
  world.core.emit({ type: "ready", entityID: hull, operatorID: OP_ID });
  assert.equal(shipOf(world, hull).escape, "rejoining");
  world.squads.shipOrder(world.op, { order: "hold", ships: [hull] });
  assert.equal(shipOf(world, hull).escape, null);
  world.refuseWarps = true;
  world.squads.shipOrder(world.op, { order: "resume", ships: [hull] });
  world.tick(1);
  world.advance(61_000);
  world.tick(1);
  assert.equal(world.calls.sentHome.length, 0, "a CEO-resumed hull is never sent home as stranded");
});

test("a resume on an escaping hull keeps the escape rejoin: it is stranded, not left crawling", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.land(hull, FAR);
  world.refuseWarps = true;
  world.squads.shipOrder(world.op, { order: "resume", ships: [hull] });
  assert.equal(shipOf(world, hull).escape, "rejoining", "still the escape rejoin after the resume");
  world.tick(1);
  world.advance(61_000);
  world.tick(1);
  assert.deepEqual(world.calls.sentHome.map((entry) => entry.characterIDs), [[C]], "stranded and sent home");
});

// --- 4: the CEO's order wins over a late event ---

test("a late ready does not overwrite a CEO order", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.squads.shipOrder(world.op, { order: "hold", ships: [hull] });
  world.core.emit({ type: "ready", entityID: hull, operatorID: OP_ID });
  const ship = shipOf(world, hull);
  assert.equal(ship.held, true);
  assert.equal(ship.order.kind, "hold");
});

test("a ready for a CEO-held hull the brain still has releases it", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.squads.shipOrder(world.op, { order: "hold", ships: [hull] });
  world.core.released.length = 0;
  world.core.states.set(hull, { phase: "ready" }); // the brain has it again: not stale
  world.core.emit({ type: "ready", entityID: hull, operatorID: OP_ID });
  assert.deepEqual(world.core.released, [hull]);
  assert.equal(shipOf(world, hull).order.kind, "hold");
});

test("a late escaping does not take a hull from its CEO order, but is still counted", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.squads.shipOrder(world.op, { order: "hold", ships: [hull] });
  world.core.emit({ type: "escaping", entityID: hull, operatorID: OP_ID, hp: { shield: 0.1 } });
  assert.equal(shipOf(world, hull).held, true);
  assert.equal(world.calls.notes.length, 1);
});

// --- 5: a ready hull waits for a mate still away ---

function twoAway() {
  const world = grid();
  engaged(world);
  const a = world.hullOf(A);
  const b = world.hullOf(B);
  const c = world.hullOf(C);
  world.op.attendees[A].state = "lost";
  world.entities.delete(a);
  world.core.escape(b, OP_ID);
  world.core.escape(c, OP_ID);
  world.land(b, FAR);
  world.land(c, { x: -7_864_320, y: 0, z: 0 });
  world.core.states.set(c, { phase: "ready" });
  world.core.emit({ type: "ready", entityID: c, operatorID: OP_ID });
  return { world, b, c };
}

test("with no fleet on grid and a mate still away, a ready hull waits claimed", () => {
  const { world, c } = twoAway();
  assert.equal(world.calls.sentHome.length, 0);
  assert.equal(world.core.released.includes(c), false);
});

test("when the mate is ready too, both rejoin at the op's anchor", () => {
  const { world, b, c } = twoAway();
  world.core.states.set(b, { phase: "ready" });
  world.core.emit({ type: "ready", entityID: b, operatorID: OP_ID });
  assert.ok(world.core.released.includes(b) && world.core.released.includes(c));
  world.tick(1);
  const anchor = { x: 0, y: 0, z: 0 };
  for (const id of [b, c]) {
    const warp = world.warps.find((entry) => entry.entityID === id);
    assert.ok(warp, `${id} warps`);
    assert.ok(Math.hypot(warp.point.x - anchor.x, warp.point.y - anchor.y) < 10_000, "to the anchor");
  }
  assert.equal(world.calls.sentHome.length, 0);
});

test("after three minutes of waiting the ready hull goes home", () => {
  const { world, c } = twoAway();
  world.advance(170_000);
  world.tick(1);
  assert.equal(world.calls.sentHome.length, 0);
  world.advance(10_000);
  world.tick(1);
  assert.deepEqual(world.calls.sentHome.map((entry) => entry.characterIDs), [[C]]);
  assert.ok(world.core.released.includes(c));
});

test("a lone ready hull whose mates are lost goes home at once", () => {
  const world = grid();
  engaged(world);
  for (const id of [A, B]) {
    world.op.attendees[id].state = "lost";
    world.entities.delete(world.hullOf(id));
  }
  const c = world.hullOf(C);
  world.core.escape(c, OP_ID);
  world.core.emit({ type: "ready", entityID: c, operatorID: OP_ID });
  assert.deepEqual(world.calls.sentHome.map((entry) => entry.characterIDs), [[C]]);
});

// --- 6: switching off stops every escape the brain has ---

test("switching escape off releases a hull the brain has even before the op saw it", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.states.set(hull, { phase: "leaving" }); // no event yet
  world.op.escape = false;
  world.poll();
  assert.ok(world.core.released.includes(hull));
});

// --- 7: availability once per pass ---

test("core availability is read once per supervisor pass, not per hull", () => {
  const core = fakeCore();
  const inner = escapeFor(core);
  let reads = 0;
  const counted = { ...inner, available: () => { reads += 1; return inner.available(); } };
  const world = grid({ core, escape: counted });
  engaged(world);
  reads = 0;
  world.tick(1);
  assert.ok(reads <= 1, `read ${reads} times`);
});

// --- 8: a handler that throws after the release ---

test("a ready handler that throws after the release still ends with the hull on its way home", () => {
  const world = grid();
  engaged(world);
  for (const id of [A, B]) {
    world.op.attendees[id].state = "lost";
    world.entities.delete(world.hullOf(id));
  }
  const c = world.hullOf(C);
  world.core.escape(c, OP_ID);
  world.land(c, FAR);
  const real = world.ops.sendHomeFromGrid;
  let thrown = false;
  world.ops.sendHomeFromGrid = (...args) => {
    if (!thrown) {
      thrown = true;
      throw new Error("send home broke");
    }
    return real(...args);
  };
  world.core.emit({ type: "ready", entityID: c, operatorID: OP_ID });
  assert.ok(thrown);
  assert.ok(world.core.released.includes(c));
  world.poll();
  assert.equal(world.squads.describe(world.op).leaving, 1, "the poll's safety net sends it home");
});

// --- the rejoined hull is flagged again once back under the supervisor ---

test("a hull back from an escape carries allowEscape again on its first fleet write", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.land(hull, FAR);
  world.core.states.set(hull, { phase: "ready" });
  world.core.emit({ type: "ready", entityID: hull, operatorID: OP_ID });
  world.tick(1);
  world.land(hull, world.warps.at(-1).point);
  world.writes.length = 0;
  world.tick(4);
  const writes = world.writes.filter((write) => write.id === hull);
  const firstFleet = writes.findIndex((write) => write.overrides.allowEscape === true);
  assert.ok(firstFleet >= 0);
  assert.ok(writes.slice(firstFleet).every((write) => write.overrides.allowEscape === true));
});

// --- 6: a rejoin with no commander on grid goes to where the fleet is ---

function commanderAway() {
  const world = grid();
  engaged(world);
  const fcID = world.squads.describe(world.op).commanderID;
  assert.ok(fcID, "the op has elected a commander");
  const others = world.squads.describe(world.op).ships.map((ship) => ship.entityID).filter((id) => id !== fcID);
  world.core.escape(fcID, OP_ID);
  world.land(fcID, FAR);
  return { world, fcID, others };
}

test("a rejoin with no lead flies to the point the op calls the fleet, not the anchor", () => {
  const { createCombatControl } = require("../src/_secondary/playerCorporations/playerCorpCombatControl");
  const COMMANDER = 1001;
  const HULL = 1002;
  const MATE = 1003;
  const FIGHT = { x: 0, y: 400_000_000, z: 0 }; // 400 km from the anchor
  const entities = new Map([
    [COMMANDER, { itemID: COMMANDER, kind: "ship", position: { x: 7_864_320, y: 0, z: 0 }, radius: 50 }],
    [HULL, { itemID: HULL, kind: "ship", position: { x: -7_864_320, y: 0, z: 0 }, radius: 50 }],
    [MATE, { itemID: MATE, kind: "ship", position: { ...FIGHT }, radius: 50 }],
  ]);
  const scene = { getEntityByID: (id) => entities.get(id) || null };
  const warps = [];
  const npc = {
    getControllerByEntityID: () => ({ manualOrder: null }),
    setControllerAnchor: () => {}, wakeNpcController: () => {}, pauseNpcController: () => {},
    activateNpcController: () => {}, clearManualOrder: () => {}, issueManualOrder: () => ({ success: true }),
    setBehaviorOverrides: () => {},
  };
  const control = createCombatControl({ npc, warp: (entityID, point) => { warps.push({ entityID, point }); return { success: true }; } });
  const state = {
    opID: "op", systemID: 1, anchor: { position: { x: 0, y: 0, z: 0 } },
    fleet: { fcEntityID: COMMANDER },
    away: new Map([[COMMANDER, { phase: "leaving" }]]),
    held: new Map(),
    characterByEntity: new Map([[COMMANDER, 1], [HULL, 2], [MATE, 3]]),
    squadByEntity: new Map(), foes: new Map(),
    fleetPointFor: () => FIGHT,
  };
  control.rejoinFromEscape(state, HULL, 1_000);
  control.tick(state, scene, 1_000);
  assert.equal(warps.length, 1, "the hull warps");
  assert.ok(Math.abs(warps[0].point.y - FIGHT.y) < 20_000, `towards the fight, got y=${warps[0].point.y}`);
  // Without the hook (a hand-built state) the anchor is the fallback.
  delete state.fleetPointFor;
  state.held.clear();
  entities.get(HULL).position = { x: -7_864_320, y: 0, z: 0 };
  control.rejoinFromEscape(state, HULL, 2_000);
  control.tick(state, scene, 2_000);
  assert.ok(Math.hypot(warps[1].point.x, warps[1].point.y) < 20_000, "the anchor without the hook");
});

test("recovered hulls with nobody else on grid go to the anchor, not to each other", () => {
  const { world, fcID, others } = commanderAway();
  const [mate, gone] = others;
  world.entities.delete(gone);
  world.op.attendees[Object.values(world.op.attendees).find((a) => world.hullOf(a.characterID) === gone).characterID].state = "lost";
  world.core.escape(mate, OP_ID);
  world.land(mate, { x: -7_864_320, y: 0, z: 0 });
  for (const id of [fcID, mate]) {
    world.core.states.set(id, { phase: "ready" });
    world.core.emit({ type: "ready", entityID: id, operatorID: OP_ID });
  }
  world.tick(1);
  for (const id of [fcID, mate]) {
    const warp = world.warps.find((entry) => entry.entityID === id);
    assert.ok(warp, `${id} warps`);
    assert.ok(Math.hypot(warp.point.x, warp.point.y) < 10_000, "to the anchor");
  }
});
