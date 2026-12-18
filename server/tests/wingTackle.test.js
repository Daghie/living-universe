"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createProtectionCombat } = require("../src/space/npc/ambientTraffic/livingProtectionCombat");
const { createPirateHuntCoordinator } = require("../src/space/npc/ambientTraffic/pirateHuntCoordinator");
const wingTackler = require("../src/space/npc/ambientTraffic/livingWingTackler");
const npcTackle = require("../src/space/npc/npcTackle");
const npcOrders = require("../src/space/npc/npcOrders");

// Owner decision, 28 Oct 2026 (tackler option 1): one TACKLER per guard, escort
// and raider wing. It carries a point and a web, burns in, orbits at about 0.7 of
// its shortest tackle reach, lands the point first, then the web, then shoots.
// The rest of the wing keeps fighting at weapon range. One tackler per target.

const pointFit = new Set([11, 21, 31, 41]);
const hasPoint = entity => pointFit.has(entity.itemID);

function guardFixture() {
  // Two guard wings of three; the first hull of each carries a point.
  const ships = [11, 12, 13, 21, 22, 23].map(itemID => ({ itemID, kind: "ship", nativeNpc: true,
    mass: itemID % 10 === 1 ? 1_000_000 : 10_000_000, position: { x: itemID * 100, y: 0, z: 0 } }));
  const attackers = [901, 902].map(itemID => ({ itemID, kind: "ship", position: { x: 5000, y: 0, z: 0 } }));
  const all = [...ships, ...attackers];
  const controllers = new Map(all.map(e => [e.itemID, {}]));
  const orders = [];
  const npc = { getControllerByEntityID: id => controllers.get(id),
    issueManualOrder(id, spec) {
      orders.push({ id, ...spec });
      controllers.get(id).manualOrder = { ...spec, orderID: orders.length };
      return { success: true, orderID: orders.length };
    } };
  const wings = [{ flightID: "w1", family: "police", materialized: true, entityIDs: [11, 12, 13] },
    { flightID: "w2", family: "police", materialized: true, entityIDs: [21, 22, 23] }];
  const live = f => f.entityIDs.map(id => all.find(e => e.itemID === id));
  for (const wing of wings) wingTackler.designate(wing, live(wing), { hasPoint });
  const scene = { getCurrentSimTimeMs: () => 10000, dynamicEntities: new Map(all.map(e => [e.itemID, e])) };
  const combat = createProtectionCombat({ npc: () => npc, scene: () => scene, live,
    entity: (_f, id) => all.find(e => e.itemID === id) });
  const last = id => [...orders].reverse().find(o => o.id === id);
  return { combat, wings, ships, attackers, orders, last, controllers };
}

test("each guard wing names exactly one tackler, a hull that carries a point", () => {
  const f = guardFixture();
  assert.deepEqual(f.ships.filter(e => e.npcWingTackler === true).map(e => e.itemID), [11, 21]);
  const noPoint = [{ itemID: 51, mass: 1 }, { itemID: 52, mass: 2 }];
  assert.equal(wingTackler.designate({ family: "police" }, noPoint, { hasPoint }), 0,
    "a wing with no point-fitted hull has no tackler (a web-only hull cannot hold anyone)");
  assert.equal(noPoint.some(e => e.npcWingTackler), false);
});

test("the tackler is the smallest point-fitted hull, ties broken by speed then wing order", () => {
  const wing = [{ itemID: 31, mass: 9e6, maxVelocity: 300 }, { itemID: 41, mass: 1e6, maxVelocity: 200 },
    { itemID: 11, mass: 1e6, maxVelocity: 400 }, { itemID: 12, mass: 1e5 }];
  assert.equal(wingTackler.designate({ family: "pirate" }, wing, { hasPoint }), 11);
  assert.equal(wing.filter(e => e.npcWingTackler).length, 1);
});

test("raider, escort and in-flight escort wings get a tackler; scouts, haulers and miners do not", () => {
  const hull = () => [{ itemID: 11, mass: 1, npcRole: "escort" }, { itemID: 12, mass: 2, npcRole: "salvage" }];
  assert.equal(wingTackler.designate({ family: "pirate" }, hull(), { hasPoint }), 11);
  assert.equal(wingTackler.designate({ family: "escort" }, hull(), { hasPoint }), 11);
  assert.equal(wingTackler.designate({ family: "defence" }, hull(), { hasPoint }), 11);
  assert.equal(wingTackler.designate({ family: "salvage" }, hull(), { hasPoint }), 11,
    "the salvage crew's own escort Merlins carry the tackler");
  assert.equal(wingTackler.designate({ family: "pirate", pirateRole: "scout" }, hull(), { hasPoint }), 0);
  assert.equal(wingTackler.designate({ family: "hauler" }, hull(), { hasPoint }), 0);
  assert.equal(wingTackler.designate({ family: "miner" }, hull(), { hasPoint }), 0);
  const salvager = [{ itemID: 11, mass: 1, npcRole: "salvage" }];
  assert.equal(wingTackler.designate({ family: "salvage" }, salvager, { hasPoint }), 0,
    "the salvager itself is never the tackler");
});

test("guards on a call: one tackler per attacker, tacklers flagged on their order, the rest attack as before", () => {
  const f = guardFixture();
  f.combat.engageAttackers(f.wings, { ownerID: "call" }, [901, 902], 10000);
  const tacklerOrders = [11, 21].map(f.last);
  assert.deepEqual(tacklerOrders.map(o => o.tackle), [true, true]);
  assert.deepEqual(tacklerOrders.map(o => o.targetID).sort(), [901, 902], "one tackler per target");
  for (const id of [12, 13, 22, 23]) {
    assert.equal(f.last(id).type, "attack");
    assert.equal(f.last(id).targetID, 901, "the rest of the wing keeps the focus target");
    assert.equal(f.last(id).tackle, undefined);
  }
});

test("a second tackler on a single attacker does not double up: it fights as a normal wing hull", () => {
  const f = guardFixture();
  f.combat.engageAttackers(f.wings, { ownerID: "call" }, [901], 10000);
  const tacklers = [11, 21].map(f.last);
  assert.equal(tacklers.filter(o => o.tackle === true).length, 1);
  assert.equal(tacklers.filter(o => o.tackle === false).length, 1);
  assert.ok(tacklers.every(o => o.type === "attack" && o.targetID === 901));
});

test("an escort answering a hit sends its tackler at the attacker", () => {
  const f = guardFixture();
  const client = { materialized: true, entityIDs: [11] };
  Object.assign(f.controllers.get(11), { lastAggressorID: 901, lastAggressedAtMs: 9000 });
  f.combat.engage(client, [f.wings[1]], { ownerID: "escort" }, 10000);
  assert.equal(f.last(21).tackle, true);
  assert.equal(f.last(21).targetID, 901);
  assert.equal(f.last(22).tackle, undefined);
});

test("the tackle flag survives order normalisation", () => {
  assert.equal(npcOrders.normalizeOrder({ type: "attack", targetID: 5, tackle: true }).tackle, true);
  assert.equal(npcOrders.normalizeOrder({ type: "attack", targetID: 5, tackle: false }).tackle, false);
  assert.equal(npcOrders.normalizeOrder({ type: "attack", targetID: 5 }).tackle, null);
});

test("hostile modules land point first, then web, then the rest, fit order breaking ties", () => {
  const entry = (family, id) => ({ id, definition: { family } });
  const ordered = npcTackle.orderHostileModules([entry("targetPainter", 1), entry("stasisWebifier", 2),
    entry("warpDisruptor", 3), entry("energyNeutralizer", 4), entry("warpScrambler", 5)]);
  assert.deepEqual(ordered.map(e => e.id), [3, 5, 2, 1, 4]);
});

test("a pirate hunt names only point-fitted hulls as tacklers", () => {
  // The coordinator's own dedicated-scout case (pirateHuntCoordinator.test.js),
  // with a scout flight of two hulls: one web-only, one with a point.
  const flights = ["scout", "corp-backup", "home", "ally-backup", "ally-home"].map((id, i) => ({
    flightID: id, currentSystemID: 1, actorIDs: [`${id}-web`, `${id}-point`], strength: 2, ready: false,
    corporationID: i < 3 ? 10 : 20, allianceID: 5, baseID: i < 3 ? 100 : 200 }));
  const leader = flights[0];
  Object.assign(leader, { pirateRole: "scout", tackle: true, ready: true });
  flights[1].currentSystemID = 3; flights[3].currentSystemID = 2;
  const report = { source: "sighting", observerFlightID: "scout", observedAtMs: 1, expiresAtMs: 60000,
    targetID: 99, systemID: 1, typeID: 2, certainty: "confirmed", location: { position: { x: 1000, y: 0, z: 0 } } };
  const d = { flights: () => flights, flight: id => flights.find(f => f.flightID === id),
    type: id => ({ groupName: id === 1 ? "Industrial" : "Battleship" }), safe: id => id > 0 && id < 8,
    available: f => !f.missionJourney && !f.busy, affiliation: f => f, hulls: f => f.actorIDs.length,
    atHome: f => f.currentSystemID === 1, anchor: systemID => ({ systemID, anchorID: systemID * 100 }),
    strength: f => f.strength, near: f => f.ready, tackle: f => f.tackle === true, order() {}, mark() {}, log() {},
    clear: f => { f.huntReport = null; }, follow: () => true,
    targetStrength: reports => reports.reduce((sum, r) => sum + (r.typeID === 2 ? 8 : 1), 0),
    inSystem: (ship, r) => ship.currentSystemID === r.systemID,
    // Scouts may be any hull; tacklers only the hulls with a point.
    scouts: f => f.actorIDs, tacklers: f => f.actorIDs.filter(id => id.endsWith("-point")),
    journeys: { pathTo: (s, t) => s === t ? [s] : s === 3 ? [3, 2, t] : [s, t],
      assign(id, spec) { const f = d.flight(id); if (f.missionJourney) return { success: false };
        f.missionJourney = { ownerID: spec.ownerID, status: "outbound", home: { systemID: f.currentSystemID },
          casualties: [], destination: spec.destination }; return { success: true }; },
      divert(id, _o, destination) { d.flight(id).missionJourney.destination = destination; return { success: true }; },
      returnHome(id) { d.flight(id).missionJourney.pending = { returning: true }; return { success: true }; } } };
  const coordinator = createPirateHuntCoordinator(d);
  coordinator.start(leader, [report], 1);
  coordinator.update(leader, [report], 2);
  flights[3].currentSystemID = 1;
  coordinator.update(leader, [report], 3);
  assert.equal(leader.pirateHunt.phase, "committed");
  assert.deepEqual(leader.pirateHunt.tackleIDs, ["scout-point"], "the web-only hull is never the tackler");
});

test("the hunt's own tackler pick never falls back to a hull without a point", () => {
  const { pickTacklers } = require("../src/space/npc/ambientTraffic/livingPirateHunts");
  const web = { itemID: 1 }, point = { itemID: 2 };
  const points = e => (e === point ? [{}] : []);
  assert.deepEqual(pickTacklers([web, point], points).map(e => e.itemID), [2]);
  assert.deepEqual(pickTacklers([web], points), [], "no point fitted: no tackler");
});
