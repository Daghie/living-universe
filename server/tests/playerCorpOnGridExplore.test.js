"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert");
const { createOnGridExplore, isSafeTemplate, CAN_TIMEOUT_MS } = require("../src/_secondary/playerCorporations/explore/onGridExplore");

const CREW = {
  characterID: 5, name: "Mivalve", corporationID: 9, allianceID: 0, shipItemID: 500, shipTypeID: 605,
  profileID: "p", skillMap: new Map(), analyzer: { coherence: 70, strength: 20, slots: 3, accessBonusPercent: 0 },
};

// A small world: one scene with a player, one site with cans at given
// distances, and fakes for everything the module is injected with.
function world({ cans = [{ itemID: 11, x: 500 }, { itemID: 12, x: 800 }], outcomes = ["won"], free = 1000, players = 1, items = {}, hullLost = null, alliance = 0 } = {}) {
  const t = { ms: 1_000_000 };
  const canEntities = new Map(cans.map((c) => [c.itemID, { itemID: c.itemID, position: { x: c.x, y: 0, z: 0 }, radius: 0, st: 0, fails: 0, gone: false }]));
  const hull = { itemID: 900, position: { x: 0, y: 0, z: 0 }, radius: 0 };
  const scene = {
    sessions: new Map(Array.from({ length: players }, (_, i) => [i, {}])),
    getEntityByID: (id) => (id === 900 ? (scene.hullGone ? null : hull) : null),
  };
  const log = { spawned: 0, orders: [], destroyed: 0, banked: [], bankSystems: [], activated: [], completed: [], marks: [], settled: [], loot: [] };
  const queue = outcomes.slice();
  const cargoItems = new Map();
  const lootLeft = Object.fromEntries(cans.map((c) => [c.itemID, (items[c.itemID] || [{ itemID: c.itemID * 10, typeID: 99, quantity: 2 }]).slice()]));
  const work = {
    prepare: () => ({ success: true }),
    openCans: () => [...canEntities.values()]
      .filter((e) => !e.gone && (e.st !== 2 || lootLeft[e.itemID].length > 0))
      .map((e) => ({ entity: e, itemID: e.itemID, hacked: e.st === 2, hasItems: lootLeft[e.itemID].length > 0, canAttempt: e.st === 0 })),
    listCans: () => [...canEntities.values()].map((e) => ({ entity: e, itemID: e.itemID })),
    solveCan: () => queue.shift() || "won",
    markHacking: (sc, e) => { e.st = 1; log.marks.push(["hacking", e.itemID]); },
    markSecure: (sc, e) => { e.st = 0; log.marks.push(["secure", e.itemID]); },
    settleCan: (sc, e, outcome) => {
      log.settled.push([e.itemID, outcome]);
      if (outcome === "won") { e.st = 2; return { success: true }; }
      e.fails += 1; e.dungeonSiteContentFailureCount = e.fails; e.st = 0;
      if (e.fails >= 2) { e.gone = true; return { success: true, destroyed: true }; }
      return { success: true };
    },
    completeSite: (sc, inst, canID) => { log.completed.push([inst, canID]); return true; },
  };
  const hullEnt = hull;
  const deps = {
    getScene: (sys) => (sys === 77 ? scene : null),
    listCorporationIDs: () => [9],
    candidates: (corp, busy) => (busy.has(5) ? [] : [CREW]),
    systemsFor: () => [76, 77],
    sitesIn: () => [{ instanceID: "i1", siteKey: "s1", name: "Data site", systemID: 77, position: { x: 0, y: 0, z: 0 } }],
    work,
    hullLost,
    getCorporationRecord: () => ({ allianceID: alliance }),
    npc: {
      spawnNpcBatchInSystem: (systemID, options) => { log.spawned += 1; log.spawnOptions = options; return { success: true, data: { spawnedEntityIDs: [900] } }; },
      setControllerAnchor() {},
      issueManualOrder: (id, o) => { log.orders.push(o.targetID); return { success: true }; },
      wakeNpcController() {},
      destroyNpcControllerByEntityID: () => { log.destroyed += 1; },
    },
    modules: {
      analyzer: () => ({ itemID: 1, typeID: 22175 }),
      activate: (sc, h, m, target) => { log.activated.push(target); return { success: true, durationMs: 10_000 }; },
    },
    cargo: {
      free: () => free,
      snapshot: () => new Map(),
      list: () => [...cargoItems].map(([itemID, quantity]) => ({ itemID, quantity })),
      typeVolume: () => 1,
    },
    loot: {
      items: (canID) => lootLeft[canID].slice(),
      take: ({ canItemID, item }) => {
        lootLeft[canItemID] = lootLeft[canItemID].filter((i) => i.itemID !== item.itemID);
        cargoItems.set(item.itemID, item.quantity);
        log.loot.push(item.itemID);
        return { success: true };
      },
    },
    bank: ({ itemID, quantity, systemID }) => { log.banked.push([itemID, quantity]); log.bankSystems.push(systemID); return { success: true }; },
    now: () => t.ms,
    setRepeating: () => 1,
    clearRepeating: () => {},
  };
  const run = createOnGridExplore(deps);
  const advance = (ms) => { t.ms += ms; run.tick(); };
  return { run, t, hull, scene, canEntities, log, advance, deps };
}

// Moves the hull next to a can, as its follow order would.
const flyTo = (w, canID) => { w.hull.position = { ...w.canEntities.get(canID).position }; };

test("a safe template has no encounters and no hazards", () => {
  assert.equal(isSafeTemplate({ populationHints: { encounters: [], hazards: [] } }), true);
  assert.equal(isSafeTemplate({}), true);
  assert.equal(isSafeTemplate({ populationHints: { encounters: [{ trigger: "on_load" }] } }), false);
  assert.equal(isSafeTemplate({ populationHints: { hazards: [{ kind: "sleeper_toxic_cloud" }] } }), false);
  assert.equal(isSafeTemplate(null), false);
});

test("an explorer flies to a watched site, hacks and loots every can, banks and clears", () => {
  const w = world();
  w.run.poll();
  assert.equal(w.log.spawned, 1);
  assert.equal(w.run.isFlying(5).instanceID, "i1");
  w.run.tick(); // picks the nearest can and flies at it
  assert.deepEqual(w.log.orders, [11]);
  w.run.tick(); // within range: starts the cycle
  assert.deepEqual(w.log.activated, [11]);
  assert.deepEqual(w.log.marks.at(-1), ["hacking", 11]);
  w.advance(5_000);
  assert.equal(w.canEntities.get(11).st, 1, "still hacking mid-cycle");
  w.advance(5_100);
  assert.deepEqual(w.log.settled, [[11, "won"]]);
  w.run.tick(); // loots can 11 (hull is within range of both)
  assert.deepEqual(w.log.loot, [110]);
  w.run.tick(); // next can
  w.run.tick();
  assert.deepEqual(w.log.activated, [11, 12]);
  w.advance(10_100);
  w.run.tick();
  assert.deepEqual(w.log.loot, [110, 120]);
  w.run.tick(); // nothing open: done
  assert.equal(w.run.isFlying(5), null);
  assert.equal(w.log.destroyed, 1);
  assert.deepEqual(w.log.banked, [[110, 2], [120, 2]]);
  assert.deepEqual(w.log.bankSystems, [77, 77], "banked for the site's system, so the closest office is chosen");
  assert.deepEqual(w.log.completed, [["i1", 12]]);
});

test("the explorer hull is owned by the member and carries the corp, the alliance read at spawn and no NPC bounty", () => {
  const w = world({ alliance: 99000002 }); // the crew record still says 0: the corp record is read at spawn
  w.run.poll();
  const options = w.log.spawnOptions;
  assert.equal(options.ownerIDOverride, CREW.characterID);
  assert.equal(options.corporationIDOverride, 9);
  assert.equal(options.allianceIDOverride, 99000002);
  assert.equal(options.bountyOverride, 0);
  assert.equal(options.warFactionIDOverride, 0);
  assert.equal(Object.hasOwn(options, "characterID"), false);
  assert.equal(w.hull.characterID, undefined, "the hull is not given a server-side character");
  assert.equal(w.hull.npcPilotCharacterID, CREW.characterID);
});

test("a lost attempt is played again; two losses destroy the can and the run goes on", () => {
  const w = world({ cans: [{ itemID: 11, x: 500 }], outcomes: ["lost", "lost"] });
  w.run.poll();
  w.run.tick();
  w.run.tick();
  w.advance(10_100);
  w.run.tick(); // can still there: second attempt starts
  w.advance(10_100);
  assert.deepEqual(w.log.settled, [[11, "lost"], [11, "lost"]]);
  assert.equal(w.canEntities.get(11).gone, true);
  w.run.tick();
  assert.equal(w.run.isFlying(5), null, "no can left: the run ends");
});

test("the hull leaves when the player leaves, and a cycle cut short resets the can", () => {
  const w = world();
  w.run.poll();
  w.run.tick();
  w.run.tick();
  assert.equal(w.canEntities.get(11).st, 1);
  w.scene.sessions.clear();
  w.run.tick();
  assert.equal(w.run.isFlying(5), null);
  assert.equal(w.canEntities.get(11).st, 0, "back to secure");
  assert.equal(w.log.destroyed, 1);
  assert.deepEqual(w.log.completed, [], "the site is not completed");
});

test("a full cargo ends the run and banks what it has", () => {
  const w = world({ free: 1 }); // room for 1 m3; the loot stack is 2 m3
  w.run.poll();
  w.run.tick();
  w.run.tick();
  w.advance(10_100);
  w.run.tick();
  assert.equal(w.run.isFlying(5), null);
  assert.deepEqual(w.log.loot, []);
});

test("a can the hull cannot reach is given up after the timeout", () => {
  const w = world({ cans: [{ itemID: 11, x: 900_000 }] });
  w.run.poll();
  w.run.tick();
  w.advance(CAN_TIMEOUT_MS + 1_000);
  w.run.tick();
  assert.equal(w.run.isFlying(5), null);
});

test("no run starts without a player in the system", () => {
  const w = world({ players: 0 });
  w.run.poll();
  assert.equal(w.log.spawned, 0);
});

test("a member flies one site at a time", () => {
  const w = world();
  w.run.poll();
  w.run.poll();
  assert.equal(w.log.spawned, 1);
});

test("a restart's saved run is banked once", () => {
  const w = world();
  const saved = [{ corporationID: 9, characterID: 5, name: "Mivalve", shipItemID: 500, startCargo: [[7, 1]], systemID: 88 }];
  const removed = [];
  const run = createOnGridExplore({ ...w.deps, ledger: { list: () => saved, save() {}, remove: (e) => removed.push(e.characterID) } });
  run.poll();
  assert.deepEqual(removed, [5]);
});

test("a can that lost in an earlier run gets a new board, not the lost one again", () => {
  const w = world({ cans: [{ itemID: 11, x: 500 }], outcomes: ["lost", "won", "won"] });
  const attempts = [];
  const solve = w.deps.work.solveCan;
  w.deps.work.solveCan = (args) => { attempts.push(args.attempt); return solve(args); };
  w.run.poll();
  w.run.tick(); // flies at can 11
  w.run.tick(); // first cycle
  w.advance(10_100); // lost; the second cycle starts
  w.scene.sessions.clear();
  w.run.tick(); // the player left mid-cycle: the hull leaves, nothing played
  assert.equal(w.run.isFlying(5), null);
  w.scene.sessions.set(0, {});
  w.run.poll();
  w.run.tick();
  w.run.tick(); // the next run's cycle on the same can
  assert.equal(attempts.length, 3);
  assert.ok(attempts.slice(1).every((n) => n !== attempts[0]), `replayed the lost board: ${attempts}`);
});

test("a hull killed in space books the member's loss; a normal end books none", () => {
  const losses = [];
  const w = world({ hullLost: (loss) => losses.push(loss) });
  w.run.poll();
  w.run.tick();
  w.scene.hullGone = true;
  w.run.tick();
  assert.equal(w.run.isFlying(5), null);
  assert.equal(losses.length, 1);
  assert.equal(losses[0].characterID, 5);
  assert.equal(losses[0].corporationID, 9);
  assert.equal(losses[0].systemID, 77);
  assert.equal(losses[0].entityID, 900);
  assert.equal(losses[0].shipItemID, 500);

  const calm = [];
  const w2 = world({ cans: [], hullLost: (loss) => calm.push(loss) });
  w2.run.poll();
  w2.run.tick();
  w2.run.tick();
  assert.deepEqual(calm, []);
});
