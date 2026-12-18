"use strict";

require("./helpers/testEnv")();

// The two escape hooks in LU's fleet supervisor (allianceFcFleet.js):
// `fleet.overridesFor` sees every behaviour-override write the supervisor
// makes, and `fleet.isAway` takes a hull out of every pass. Without them the
// supervisor writes and orders as LU's did.

const test = require("node:test");
const assert = require("node:assert/strict");

const fleetRoster = require("../src/_secondary/allianceAi/fleetRoster");
const { loadSupervisor } = require("./helpers/playerCorp/supervisor");

// Commander 1, sniper 2, brawler 3, tackler 4; foes 900 and 901.
function world() {
  const entities = new Map();
  const add = (itemID, x) => entities.set(itemID, { itemID, kind: "ship", position: { x, y: 0, z: 0 }, radius: 50, velocity: { x: 0, y: 0, z: 0 }, maxVelocity: 300 });
  for (const [id, x] of [[1, 0], [2, 0], [3, 0], [4, 0], [900, 10_000], [901, 40_000]]) add(id, x);
  const scene = { getEntityByID: (id) => entities.get(Number(id)) || null };
  const controllers = new Map([1, 2, 3, 4].map((id) => [id, { manualOrder: null }]));
  const writes = [];
  const posted = new Map();
  const npcService = {
    getControllerByEntityID: (id) => controllers.get(id) || null,
    setControllerAnchor: () => ({ success: true }),
    setBehaviorOverrides: (id, overrides) => writes.push({ id, overrides }),
    wakeNpcController: () => {},
    clearManualOrder: (id) => { if (controllers.has(id)) controllers.get(id).manualOrder = null; return { success: true }; },
    issueManualOrder: (id, order) => {
      controllers.get(id).manualOrder = order;
      posted.set(id, order.targetID);
      return { success: true };
    },
  };
  const fc = loadSupervisor(npcService);
  const plans = {
    1: { role: "sniper", orbitDistanceMeters: 30_000 },
    2: { role: "sniper", orbitDistanceMeters: 30_000 },
    3: { role: "brawler", orbitDistanceMeters: 2_000 },
    4: { role: "tackle", orbitDistanceMeters: 8_000 },
  };
  const fleet = fc.external.buildFleetRecord({
    sideIndex: 0, allianceKey: "player-corp-op:test", allianceName: "Test", ticker: "TST", label: "test",
    fcEntityID: 1, memberEntityIDs: [1, 2, 3, 4], stationStepMeters: 1000, nowMs: 0,
  });
  Object.assign(fleet, {
    engagementRangeMeters: 50_000,
    doctrinePlans: plans,
    line: { lineCenter: { x: 0, y: 0, z: 0 }, enemyCenter: { x: 20_000, y: 0, z: 0 }, separationMeters: 20_000, lastContactAtMs: 0 },
  });
  const enemy = { fcEntityID: 0, memberEntityIDs: [900, 901], roster: fleetRoster.buildFleetRoster([900, 901], () => ({ role: "brawler" })), baseSpeeds: {} };
  return { fc, scene, fleet, enemy, writes, posted, entities };
}

// What kind of write an override object is, by its shape.
function shapeOf(overrides) {
  if (overrides.movementMode === "hold") return "commander forming";
  if (overrides.orbitDistanceMeters === undefined) return "member forming";
  return overrides.idleAnchorOrbit ? "member engaged" : "commander engaged";
}

test("every override write of a forming, engaging and fighting pass goes through overridesFor", () => {
  const { fc, scene, fleet, enemy, writes } = world();
  const seen = [];
  fleet.overridesFor = (entityID, overrides) => {
    seen.push(entityID);
    return { ...overrides, allowEscape: true };
  };
  fc.external.enterForming(scene, fleet, 0);
  fc.external.superviseFleet(scene, fleet, enemy, 1000); // formed: engages
  fleet.fcPropDeactivateMeters = 1; // the commander's drive band moved: re-written
  fc.external.superviseFleet(scene, fleet, enemy, 2500);
  assert.ok(writes.length >= 8);
  assert.equal(seen.length, writes.length, "no write bypasses the hook");
  for (const write of writes) assert.equal(write.overrides.allowEscape, true, `${write.id} ${shapeOf(write.overrides)}`);
  const shapes = new Set(writes.map((write) => shapeOf(write.overrides)));
  assert.deepEqual([...shapes].sort(), ["commander engaged", "commander forming", "member engaged", "member forming"]);
  const brawler = writes.filter((write) => write.id === 3 && shapeOf(write.overrides) === "member engaged");
  const station = writes.filter((write) => write.id === 2 && shapeOf(write.overrides) === "member engaged");
  const tackler = writes.filter((write) => write.id === 4 && shapeOf(write.overrides) === "member engaged");
  const flagship = writes.filter((write) => write.id === 1 && shapeOf(write.overrides) === "commander engaged");
  assert.ok(brawler.length && station.length && tackler.length);
  assert.ok(flagship.length >= 2, "flagship order and the propulsion resync");
});

test("without the hooks the supervisor writes LU's overrides unchanged", () => {
  const { fc, scene, fleet, enemy, writes } = world();
  fc.external.enterForming(scene, fleet, 0);
  fc.external.superviseFleet(scene, fleet, enemy, 1000);
  assert.ok(writes.length > 0);
  assert.ok(writes.every((write) => !("allowEscape" in write.overrides)));
});

test("a hull that is away gets no orders and no overrides, and holds no slot", () => {
  const { fc, scene, fleet, enemy, writes, posted } = world();
  const away = new Set([3]);
  fleet.isAway = (entityID) => away.has(entityID);
  fleet.overridesFor = (entityID, overrides) => ({ ...overrides, allowEscape: true });
  fc.external.enterForming(scene, fleet, 0);
  fc.external.superviseFleet(scene, fleet, enemy, 1000);
  fc.external.superviseFleet(scene, fleet, enemy, 2500);
  assert.ok(writes.length > 0);
  assert.ok(!writes.some((write) => write.id === 3), "no override write for the away hull");
  assert.equal(posted.has(3), false, "no order for the away hull");
  assert.deepEqual(fc.__testing.liveMemberIDs(scene, fleet), [1, 2, 4]);
  assert.equal(fleet.roster.memberIDs.includes(3), false);
  assert.equal(fleet.roster.wingIndexByEntityID[3], undefined);
});

test("a commander that is away is replaced as a dead one is, and its fleet keeps fighting", () => {
  const { fc, scene, fleet, enemy, posted } = world();
  fc.external.enterForming(scene, fleet, 0);
  fc.external.superviseFleet(scene, fleet, enemy, 1000);
  assert.equal(fleet.phase, fc.external.PHASE.ENGAGED);
  const away = new Set([1]);
  fleet.isAway = (entityID) => away.has(entityID);
  assert.equal(fc.__testing.fcAlive(scene, fleet), false);
  posted.clear();
  fc.external.superviseFleet(scene, fleet, enemy, 2500);
  assert.notEqual(fleet.fcEntityID, 1);
  assert.ok([2, 3, 4].includes(fleet.fcEntityID));
  assert.equal(fleet.phase, fc.external.PHASE.ENGAGED);
  assert.equal(posted.has(1), false, "the old commander is not ordered");
});

test("away tacklers claim nothing", () => {
  const control = world();
  control.fc.external.enterForming(control.scene, control.fleet, 0);
  control.fc.external.superviseFleet(control.scene, control.fleet, control.enemy, 1000);
  assert.ok(control.fleet.tackleClaims[4] > 0, "a tackler on grid claims a foe");
  const { fc, scene, fleet, enemy } = world();
  fleet.isAway = (entityID) => entityID === 4;
  fc.external.enterForming(scene, fleet, 0);
  fc.external.superviseFleet(scene, fleet, enemy, 1000);
  assert.equal(fleet.tackleClaims[4], undefined);
});
