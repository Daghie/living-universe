"use strict";

// F2 (bundle 18): the diagnosis line for a materialized LU miner that sits at its belt with no
// laser. Pure unit cases over a fake scene; the world row is in livingHomeDutyWatchedWorld.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMiningLaserWatch } = require("../src/_secondary/miningLaserWatch");

const T0 = 1_800_000_000_000;

function setup(options = {}) {
  const lines = [];
  let wall = T0;
  const watch = createMiningLaserWatch({ log: { info: line => lines.push(line) },
    wallNow: () => wall, ...options });
  const ships = new Map();
  const scene = { systemID: 30005304, getEntityByID: id => ships.get(id) || null };
  const fleet = { fleetID: 7, operatorID: "living_flight_1", systemID: 30005304, state: "mining", minerEntityIDs: [] };
  const addShip = id => {
    const ship = { itemID: id, mode: "STOP", activeModuleEffects: new Map() };
    ships.set(id, ship);
    fleet.minerEntityIDs.push(id);
    return ship;
  };
  // One fleet think at `now`, then the observer, as tickScene runs them.
  const think = (now, fill = () => {}) => {
    const notes = watch.beginThink(fleet, now);
    fill(notes);
    watch.observe(scene, fleet, now);
  };
  return { lines, watch, scene, fleet, ships, addShip, think, setWall: value => { wall = value; } };
}

test("a miner with no laser for more than a minute writes one line naming the think's reason", () => {
  const s = setup();
  s.addShip(101);
  for (let sec = 0; sec <= 60; sec++) s.think(T0 + sec * 1000, n => n.notes.set(101, "approaching"));
  assert.deepEqual(s.lines, [], "a minute exactly is still flying in");
  s.think(T0 + 61_000, n => n.notes.set(101, "refused:MODULE_REACTIVATING"));
  assert.deepEqual(s.lines, ["[MiningLaser] fleet=7 flight=living_flight_1 system=30005304 miner=101 " +
    "noLaserFor=61s state=mining reason=refused:MODULE_REACTIVATING"]);
  for (let sec = 62; sec < 660; sec++) s.think(T0 + sec * 1000, n => n.notes.set(101, "lock_pending"));
  assert.equal(s.lines.length, 1, "then quiet for ten minutes");
  s.think(T0 + 661_000, n => n.notes.set(101, "lock_pending"));
  assert.equal(s.lines.length, 2);
  assert.match(s.lines[1], /miner=101 noLaserFor=661s state=mining reason=lock_pending$/);
});

test("a running mining laser clears the timer, and a laser that stops starts it again", () => {
  const s = setup();
  const ship = s.addShip(101);
  for (let sec = 0; sec <= 50; sec++) s.think(T0 + sec * 1000);
  ship.activeModuleEffects.set(1, { miningEffect: true });
  s.think(T0 + 51_000);
  ship.activeModuleEffects.clear();
  for (let sec = 52; sec <= 112; sec++) s.think(T0 + sec * 1000);
  assert.deepEqual(s.lines, [], "the minute counts from the laser stopping");
  s.think(T0 + 113_000);
  assert.match(s.lines[0], /noLaserFor=61s/);
});

test("a non-mining module does not count as a laser", () => {
  const s = setup();
  s.addShip(101).activeModuleEffects.set(1, { miningEffect: false, guid: "effects.ShieldBoosting" });
  for (let sec = 0; sec <= 61; sec++) s.think(T0 + sec * 1000);
  assert.equal(s.lines.length, 1);
});

test("the fleet's own reason and then its state stand in for a miner the think never reached", () => {
  const s = setup();
  s.addShip(101);
  s.addShip(102);
  for (let sec = 0; sec <= 61; sec++) s.think(T0 + sec * 1000, n => { n.fleet = "hold_full"; });
  assert.deepEqual(s.lines.map(line => line.replace(/.* miner=(\d+) .* reason=(.*)$/, "$1 $2")), ["101 hold_full", "102 hold_full"]);
  const t = setup();
  t.addShip(201);
  t.fleet.state = "aggressed";
  for (let sec = 0; sec <= 61; sec++) t.think(T0 + sec * 1000);
  assert.match(t.lines[0], /state=aggressed reason=state:aggressed$/);
  const u = setup();
  u.addShip(301);
  for (let sec = 0; sec <= 61; sec++) u.think(T0 + sec * 1000);
  assert.match(u.lines[0], /state=mining reason=state:no_order$/, "a mining fleet that gave no order says so");
});

test("only right after a think, and never for a hull in warp, docking or gone", () => {
  const s = setup();
  const ship = s.addShip(101);
  s.think(T0);
  s.watch.observe(s.scene, s.fleet, T0 + 90_000);
  assert.deepEqual(s.lines, [], "observe between thinks decides nothing");
  ship.mode = "WARP";
  for (let sec = 1; sec <= 100; sec++) s.think(T0 + sec * 1000);
  assert.deepEqual(s.lines, [], "warping is not sitting at the belt");
  ship.mode = "STOP";
  ship.pendingDock = { stationID: 1 };
  for (let sec = 101; sec <= 200; sec++) s.think(T0 + sec * 1000);
  ship.pendingDock = null;
  s.ships.delete(101);
  for (let sec = 201; sec <= 300; sec++) s.think(T0 + sec * 1000);
  assert.deepEqual(s.lines, []);
});

test("the line budget is real time: past it, lines are counted and reported once", () => {
  const s = setup({ linesPerMinute: 3 });
  for (let id = 1; id <= 5; id++) s.addShip(id);
  for (let sec = 0; sec <= 61; sec++) s.think(T0 + sec * 1000);
  assert.equal(s.lines.length, 3);
  s.setWall(T0 + 60_000);
  s.think(T0 + 62_000);
  assert.equal(s.lines[3], "[MiningLaser] suppressed=2");
  assert.deepEqual(s.lines.slice(4).map(line => line.match(/miner=(\d+)/)[1]), ["4", "5"],
    "the two held back write in the next minute");
});
