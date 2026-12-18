"use strict";

require("./helpers/testEnv")();

// Combat op hulls and luFleetCore's pilot brain escape (contract 1.2), through
// the real squads (playerCorporations/playerCorpCombatSquads.js), the real CEO control
// and LU's real fleet supervisor on a fake grid.

const test = require("node:test");
const assert = require("node:assert/strict");

const { fakeCore } = require("./helpers/playerCorp/escapeCore");
const { A, B, C, FOE, OP_ID, engaged, grid } = require("./helpers/playerCorp/opGrid");

test("the op stamps its id on each hull at spawn, and again if the server resets it", () => {
  const world = grid();
  world.poll();
  const id = world.hullOf(A);
  assert.equal(world.entities.get(id).operatorID, OP_ID);
  world.entities.get(id).operatorID = null;
  world.poll();
  assert.equal(world.entities.get(id).operatorID, OP_ID);
});

test("every override write for a hull under the op's AI carries allowEscape; held and homeward ones never do", () => {
  const world = grid();
  const described = engaged(world);
  assert.equal(described.phase, "engaged", "the fleet engaged");
  assert.ok(world.writes.length >= 6);
  for (const write of world.writes) assert.equal(write.overrides.allowEscape, true, JSON.stringify(write));
  // Standby squad: held where it is, still under the op's AI.
  world.op.squads.dps.order = { kind: "standby" };
  world.writes.length = 0;
  world.poll();
  assert.ok(world.writes.length >= 3);
  for (const write of world.writes) assert.equal(write.overrides.allowEscape, true, "standby");
  world.op.squads.dps.order = { kind: "engage" };
  world.poll();
  world.tick(2);
  // A direct CEO order: the held overrides never carry it.
  const held = world.hullOf(A);
  world.writes.length = 0;
  const ordered = world.squads.shipOrder(world.op, { order: "orbit", ships: [held], targetID: FOE });
  assert.equal(ordered.success, true);
  world.tick(2);
  const heldWrites = world.writes.filter((write) => write.id === held);
  assert.ok(heldWrites.length >= 1);
  for (const write of heldWrites) assert.equal("allowEscape" in write.overrides, false, "a held hull never runs on its own");
  // Sent home: no flag on the way out.
  const home = world.hullOf(B);
  world.writes.length = 0;
  world.squads.leave(world.op, [B]);
  const homeWrites = world.writes.filter((write) => write.id === home);
  assert.equal(homeWrites.length, 1);
  assert.equal("allowEscape" in homeWrites[0].overrides, false);
});

test("an op with escape off, or a core without contract 1.2, writes no flag", () => {
  for (const world of [grid({ core: fakeCore({ minor: 1 }) }), grid({ settings: { opHullEscape: false } }), grid({ escape: null })]) {
    engaged(world);
    assert.ok(world.writes.length > 0);
    assert.ok(world.writes.every((write) => !("allowEscape" in write.overrides)));
  }
  const world = grid();
  world.op.escape = false;
  engaged(world);
  assert.ok(world.writes.every((write) => !("allowEscape" in write.overrides)));
});

test("switching escape off on a running op takes the flag off its hulls and releases any escaping one", () => {
  const world = grid();
  engaged(world);
  const away = world.hullOf(C);
  world.core.escape(away, OP_ID);
  world.writes.length = 0;
  world.op.escape = false;
  world.poll();
  assert.ok(world.core.released.includes(away));
  const others = world.writes.filter((write) => write.id !== away);
  assert.ok(others.length >= 2);
  assert.ok(world.writes.every((write) => !("allowEscape" in write.overrides)));
});

test("an escaping hull is left alone: out of the fleet, no orders, no writes, logged once, not lost", () => {
  const world = grid();
  engaged(world);
  const away = world.hullOf(C);
  world.core.escape(away, OP_ID, { shield: 0.18, armor: 1, structure: 1 });
  assert.deepEqual(world.calls.notes, [{ characterID: C, options: { hp: { shield: 0.18, armor: 1, structure: 1 } } }]);
  // It warps a grid box away; it is alive in the same scene.
  world.land(away, { x: 7_864_320, y: 0, z: 0 });
  world.core.states.set(away, { phase: "recovering" });
  world.writes.length = 0;
  world.controllers.get(away).manualOrder = null;
  world.tick(3);
  world.poll();
  world.tick(3);
  const described = world.squads.describe(world.op);
  assert.equal(world.writes.some((write) => write.id === away), false, "no override write");
  assert.equal(world.controllers.get(away).manualOrder, null, "no order");
  assert.equal(world.calls.lost.length, 0, "not booked lost");
  assert.ok(described.ships.some((ship) => ship.entityID === away && ship.escape === "recovering"), "still the op's hull");
  assert.equal(described.away, 1);
  assert.equal(world.calls.notes.length, 1);
});

test("a commander that escapes is replaced as a dead one is; the fleet keeps fighting", () => {
  const world = grid();
  const before = engaged(world);
  const commander = before.commanderID;
  assert.ok(commander > 0);
  world.core.escape(commander, OP_ID);
  const after = world.squads.describe(world.op);
  assert.notEqual(after.commanderID, commander);
  assert.ok(after.commanderID > 0);
  assert.equal(after.phase, "engaged");
});

test("ready with the fleet on grid: released, it warps back to the fleet (not 7,864 km of flying) and rejoins with the flag", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.land(hull, { x: 7_864_320, y: 0, z: 0 });
  world.core.states.set(hull, { phase: "ready" });
  world.core.emit({ type: "ready", entityID: hull, operatorID: OP_ID, reason: "recovered" });
  assert.ok(world.core.released.includes(hull));
  assert.equal(world.squads.describe(world.op).ships.find((ship) => ship.entityID === hull).escape, "rejoining");
  world.tick(1);
  assert.equal(world.warps.length, 1, "it warps");
  assert.equal(world.warps[0].entityID, hull);
  const commander = world.entities.get(world.squads.describe(world.op).commanderID);
  const dx = world.warps[0].point.x - commander.position.x;
  assert.ok(Math.abs(dx) < 10_000, "lands beside the commander");
  // Lands beside the fleet; it is handed back to the fleet.
  world.land(hull, world.warps[0].point);
  world.writes.length = 0;
  world.tick(4);
  const ship = world.squads.describe(world.op).ships.find((entry) => entry.entityID === hull);
  assert.equal(ship.held, false);
  assert.equal(ship.escape, null);
  const writes = world.writes.filter((write) => write.id === hull);
  const lastHeld = writes.map((write) => "allowEscape" in write.overrides).lastIndexOf(false);
  const back = writes.slice(lastHeld + 1);
  assert.ok(back.length >= 1, "the supervisor orders it again");
  assert.ok(back.every((write) => write.overrides.allowEscape === true), "with the flag once back in the fleet");
});

test("a warp that ends still far from the fleet is tried again, not handed back", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.land(hull, { x: 7_864_320, y: 0, z: 0 });
  world.core.emit({ type: "ready", entityID: hull, operatorID: OP_ID, reason: "recovered" });
  world.tick(1);
  assert.equal(world.warps.length, 1);
  world.land(hull, { x: 7_000_000, y: 0, z: 0 }); // the warp ended short
  world.tick(3);
  assert.equal(world.squads.describe(world.op).ships.find((entry) => entry.entityID === hull).held, true);
  assert.equal(world.warps.length, 2, "warps again");
});

test("a recovered hull that cannot warp back is sent home, not left to crawl", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.land(hull, { x: 7_864_320, y: 0, z: 0 });
  world.refuseWarps = true;
  world.core.emit({ type: "ready", entityID: hull, operatorID: OP_ID, reason: "recovered" });
  world.tick(2);
  const tries = world.warps.filter((warp) => warp.entityID === hull).length;
  assert.ok(tries >= 2, "tried again each tick");
  assert.equal(world.calls.sentHome.length, 0);
  const at = { ...world.entities.get(hull).position };
  world.advance(61_000);
  world.tick(1);
  assert.equal(world.entities.get(hull).position.x, at.x, "never crawled");
  assert.deepEqual(world.calls.sentHome.map((entry) => entry.characterIDs), [[C]]);
});

test("ready with no fleet left: released and sent home", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  for (const characterID of [A, B]) world.entities.delete(world.hullOf(characterID));
  world.core.emit({ type: "ready", entityID: hull, operatorID: OP_ID, reason: "recovered" });
  assert.ok(world.core.released.includes(hull));
  assert.deepEqual(world.calls.sentHome, [{ characterIDs: [C], options: { damaged: false } }]);
});

test("out: released, sent home damaged through the send-home path, never flagged again", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.land(hull, { x: 7_864_320, y: 0, z: 0 });
  world.writes.length = 0;
  world.core.emit({ type: "out", entityID: hull, operatorID: OP_ID, reason: "structure" });
  assert.ok(world.core.released.includes(hull));
  assert.deepEqual(world.calls.sentHome, [{ characterIDs: [C], options: { damaged: true } }]);
  assert.equal(world.squads.describe(world.op).leaving, 1);
  const writes = world.writes.filter((write) => write.id === hull);
  assert.equal(writes.length, 1);
  assert.equal("allowEscape" in writes[0].overrides, false);
  assert.ok(world.warps.some((warp) => warp.entityID === hull), "warps out to a celestial");
});

test("aborted: the hull is still on grid and flies with the fleet again", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.core.states.delete(hull);
  world.core.emit({ type: "aborted", entityID: hull, operatorID: OP_ID, reason: "warp-scrambled" });
  world.writes.length = 0;
  world.tick(2);
  const ship = world.squads.describe(world.op).ships.find((entry) => entry.entityID === hull);
  assert.equal(ship.escape, null);
  assert.equal(ship.held, false);
  assert.equal(world.squads.describe(world.op).away, 0);
});

test("unclaimed at its safe spot: back to the fleet by warp", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.land(hull, { x: 7_864_320, y: 0, z: 0 });
  world.core.states.delete(hull);
  world.core.emit({ type: "unclaimed", entityID: hull, operatorID: OP_ID, reason: "ready" });
  world.tick(1);
  assert.ok(world.warps.some((warp) => warp.entityID === hull));
});

test("destroyed while escaping is booked lost once, by the loss check", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.entities.delete(hull);
  world.entities.set(555, { itemID: 555, kind: "wreck", position: { x: 0, y: 0, z: 0 }, ownerID: C, sourceEntityID: hull });
  world.core.states.delete(hull);
  world.core.emit({ type: "ended", entityID: hull, operatorID: OP_ID, reason: "destroyed" });
  assert.equal(world.calls.lost.length, 0, "the event books nothing");
  world.poll();
  world.poll();
  // Lost or restaged by the loss check, never twice.
  assert.ok(world.calls.lost.length <= 1);
  assert.equal(world.squads.describe(world.op).away, 0);
});

test("standing down releases an escaping hull and removes it with the rest", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  const all = [A, B, C].map(world.hullOf);
  world.squads.standDown(world.op);
  assert.ok(world.core.released.includes(hull));
  for (const id of all) assert.ok(world.destroyed.includes(id));
});

test("the player leaving the system takes the escaping hull off grid with the rest", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  world.scene.sessions.clear();
  world.poll();
  assert.ok(world.core.released.includes(hull));
  assert.ok(world.destroyed.includes(hull));
});

test("a direct CEO order to an escaping hull releases it first, then applies", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.escape(hull, OP_ID);
  const result = world.squads.shipOrder(world.op, { order: "hold", ships: [hull] });
  assert.equal(result.success, true);
  assert.ok(world.core.released.includes(hull));
  const ship = world.squads.describe(world.op).ships.find((entry) => entry.entityID === hull);
  assert.equal(ship.held, true);
  assert.equal(ship.order.kind, "hold");
});

test("events for a hull matched by entityID when the event carries no operatorID; unknown hulls are released", () => {
  const world = grid();
  engaged(world);
  const hull = world.hullOf(C);
  world.core.states.set(hull, { phase: "leaving" });
  world.core.emit({ type: "escaping", entityID: hull, operatorID: null, hp: { shield: 0.1 } });
  assert.equal(world.calls.notes.length, 1);
  world.core.emit({ type: "ready", entityID: 424242, operatorID: null });
  assert.ok(world.core.released.includes(424242));
});

test("stop unsubscribes from escape events", () => {
  const world = grid();
  engaged(world);
  assert.equal(world.core.listeners.size, 1);
  world.squads.stop();
  assert.equal(world.core.listeners.size, 0);
});
