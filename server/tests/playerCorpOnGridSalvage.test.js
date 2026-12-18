"use strict";

require("./helpers/testEnv")();

// On-grid salvage (step 3 phase 4b): while a player is in a To Salvage
// system, a logistics member's salvage ship flies the site: lock, tractor,
// loot into the member's real ship, Salvager modules and salvage drones; it
// banks the haul to division 1 when it leaves grid.

const assert = require("node:assert/strict");
const test = require("node:test");

const { createOnGridSalvage, LOOT_RANGE_METERS, WRECK_TIMEOUT_MS } = require("../src/_secondary/playerCorporations/salvage/onGridSalvage");

const CORP = 98000001;
// Synthetic ids (ESI's own CharacterID example, and a made-up item id).
const MEMBER = 90000001;
const SHIP = 90000101;
const SYSTEM = 30000146;
const BOOKMARK = { bookmarkID: 500100, locationID: SYSTEM, x: 0, y: 0, z: 0, memo: "Wrecks" };

const BOTH_MODULES = [{ itemID: 1, typeID: 24348, kind: "tractor" }, { itemID: 2, typeID: 25861, kind: "salvager" }];

function fixture({ freeVolume = 100, wreckItems = null, drones = [], fitted = BOTH_MODULES, droneEntityIDs = [], ledger = null, cargoBefore = null, hullLost = null, alliance = 0 } = {}) {
  const calls = [];
  const spawnOptions = [];
  const keys = [];
  let clock = 0;
  let launchOk = true;
  const entities = new Map();
  const wrecks = [
    { itemID: 7001, position: { x: 20_000, y: 0, z: 0 }, radius: 10 },
    { itemID: 7002, position: { x: 40_000, y: 0, z: 0 }, radius: 10 },
  ];
  for (const wreck of wrecks) entities.set(wreck.itemID, wreck);
  const items = wreckItems || { 7001: [{ wreckItemID: 1, typeID: 25618, quantity: 2 }], 7002: [] };
  const locks = new Set();
  const active = new Map();
  const shipCargo = new Map(cargoBefore || [[111, 5]]); // a stack the ship had before
  let marked = null;
  const scene = {
    sessions: new Map([[1, {}]]),
    getEntityByID: (id) => entities.get(id) || null,
    getTargetsForEntity: () => [...locks],
    removeLockedTarget: (hull, targetID) => {
      calls.push(["unlock", targetID]);
      locks.delete(targetID);
    },
  };
  const crew = {
    characterID: MEMBER,
    name: "Salvo",
    corporationID: CORP,
    allianceID: 0,
    shipItemID: SHIP,
    shipTypeID: 16238,
    profileID: "player_corp_salvage_x",
    skillMap: new Map(),
    drones,
  };
  let picked = 0;
  let free = freeVolume;
  const service = createOnGridSalvage({
    ledger,
    hullLost,
    getScene: (systemID) => (systemID === SYSTEM ? scene : null),
    listCorporationIDs: () => [CORP],
    getCorporationRecord: () => ({ allianceID: alliance }),
    bookmarks: {
      listToSalvage: () => (marked ? [] : [BOOKMARK]),
      markDone: (request) => {
        marked = request;
        return { success: true };
      },
    },
    siteWrecks: () => wrecks.filter((wreck) => entities.has(wreck.itemID)).map((wreck) => ({ wreckID: wreck.itemID, createdAtMs: 1_700 })),
    pickMember: (corporationID, busy) => {
      picked += 1;
      return busy.has(MEMBER) ? null : crew;
    },
    npc: {
      spawnNpcBatchInSystem: (systemID, options) => {
        calls.push(["spawn", systemID, options.profileID, options.operatorKind]);
        spawnOptions.push(options);
        entities.set(9001, { itemID: 9001, position: { x: 10_000, y: 0, z: 0 }, radius: 50 });
        return { success: true, data: { spawnedEntityIDs: [9001] } };
      },
      issueManualOrder: (entityID, order) => {
        calls.push(["order", order.type, order.targetID, order.keepLock]);
        return { success: true };
      },
      clearManualOrder: () => {},
      wakeNpcController: () => {},
      setControllerAnchor: () => {},
      destroyNpcControllerByEntityID: (entityID) => {
        calls.push(["destroy", entityID]);
        entities.delete(entityID);
      },
    },
    modules: {
      fitted: () => fitted,
      activate: (s, entity, item, targetID) => {
        calls.push(["activate", item.kind, targetID]);
        active.set(item.itemID, targetID);
        return { success: true };
      },
      isActive: (entity, moduleID) => active.has(moduleID),
      deactivate: (s, entity, moduleID) => {
        calls.push(["deactivate", moduleID]);
        active.delete(moduleID);
      },
    },
    drones: {
      launch: (s, hull, options) => {
        calls.push(["launch", options.typeID, options.count, options.target.itemID]);
        if (!launchOk) return { success: false, errorMsg: "NOT_READY" };
        return { success: true, droneEntityIDs: droneEntityIDs.slice() };
      },
      assign: () => ({ success: true }),
      carrying: () => false,
      cleanup: () => calls.push(["cleanup"]),
    },
    cargo: {
      free: () => free,
      snapshot: () => new Map(shipCargo),
      list: () => [...shipCargo].map(([itemID, quantity]) => ({ itemID, quantity })),
      typeVolume: () => 10,
    },
    loot: {
      items: (wreckID) => items[wreckID] || [],
      take: ({ crew: who, wreckID, wreckItemID, key }) => {
        keys.push(key);
        calls.push(["loot", who.characterID, wreckID, wreckItemID]);
        items[wreckID] = items[wreckID].filter((item) => item.wreckItemID !== wreckItemID);
        shipCargo.set(200 + wreckItemID, 2);
        free -= 20;
        return { success: true };
      },
    },
    bank: (request) => {
      calls.push(["bank", request.itemID, request.quantity]);
      calls.push(["bankSystem", request.systemID]);
      return { success: true };
    },
    isLocked: (s, hull, targetID) => locks.has(targetID),
    now: () => clock,
    setRepeating: () => 1,
    clearRepeating: () => {},
  });
  return {
    service, calls, keys, entities, scene, locks, active, crew, wrecks, spawnOptions,
    advance: (ms) => { clock += ms; },
    setLaunchOk: (value) => { launchOk = value; },
    get marked() { return marked; },
    get picked() { return picked; },
    setFree: (value) => { free = value; },
    shipCargo,
  };
}

test("on grid: a member flies in only while a player is in the system, and flies as the member for its real ship", () => {
  const f = fixture();
  f.scene.sessions = new Map();
  f.service.poll();
  assert.equal(f.picked, 0, "nobody watching: off grid does the work");
  f.scene.sessions = new Map([[1, {}]]);
  f.service.poll();
  assert.deepEqual(f.calls[0], ["spawn", SYSTEM, "player_corp_salvage_x", "player_corp_op"]);
  const hull = f.entities.get(9001);
  assert.equal(hull.pilotCharacterID, MEMBER);
  assert.deepEqual(hull.lootRightsActingFor, { characterID: MEMBER, corporationID: CORP });
  assert.equal(hull.salvageRewardLocationID, SHIP, "salvage goes to the member's real ship");
  assert.equal(hull.skillMap, f.crew.skillMap, "the member's own skills fly the hull");
  assert.ok(f.service.isFlying(MEMBER));
  f.service.poll();
  assert.equal(f.calls.filter((call) => call[0] === "spawn").length, 1, "one hull per site");
});

test("on grid: the salvage hull is owned by the member and carries the corp, the alliance read at spawn and no NPC bounty", () => {
  const f = fixture({ alliance: 99000002 });
  f.service.poll();
  const options = f.spawnOptions[0];
  assert.equal(options.ownerIDOverride, MEMBER);
  assert.equal(options.corporationIDOverride, CORP);
  assert.equal(options.allianceIDOverride, 99000002);
  assert.equal(options.bountyOverride, 0);
  assert.equal(Object.hasOwn(options, "characterID"), false);
  assert.equal(f.entities.get(9001).characterID, undefined);
});

test("on grid: lock, tractor, loot into the real ship, then the salvagers", () => {
  const f = fixture();
  f.service.poll();
  f.service.tick();
  assert.deepEqual(f.calls.find((call) => call[0] === "order"), ["order", "follow", 7001, true], "nearest wreck, lock kept");
  assert.ok(!f.calls.some((call) => call[0] === "activate"), "nothing runs before the lock");
  f.locks.add(7001);
  f.service.tick();
  assert.deepEqual(f.calls.filter((call) => call[0] === "activate"), [["activate", "tractor", 7001]], "out of reach: tractor");
  // The tractor brings it in.
  f.entities.get(7001).position = { x: 10_000 + LOOT_RANGE_METERS / 2, y: 0, z: 0 };
  f.service.tick();
  assert.ok(f.calls.some((call) => call[0] === "deactivate" && call[1] === 1), "tractor off in reach");
  assert.deepEqual(f.calls.filter((call) => call[0] === "loot"), [["loot", MEMBER, 7001, 1]]);
  assert.deepEqual(f.calls.filter((call) => call[0] === "activate").pop(), ["activate", "salvager", 7001]);
  // Salvaged: eve.js removes the wreck; the hull goes for the next one.
  f.entities.delete(7001);
  f.service.tick();
  assert.deepEqual(f.calls.filter((call) => call[0] === "order").pop(), ["order", "follow", 7002, true]);
});

test("on grid: a finished site is banked, moved to Salvaged and the hull leaves", () => {
  const f = fixture();
  f.service.poll();
  f.locks.add(7001);
  f.entities.get(7001).position = { x: 10_500, y: 0, z: 0 };
  f.service.tick();
  f.service.tick();
  f.entities.delete(7001);
  f.entities.delete(7002);
  const ended = f.service.tick();
  assert.equal(ended, undefined);
  assert.deepEqual(f.calls.filter((call) => call[0] === "bank"), [["bank", 201, 2]], "only what the run added, not the ship's own stack");
  assert.deepEqual(f.marked, { corporationID: CORP, bookmarkIDs: [BOOKMARK.bookmarkID] });
  assert.ok(f.calls.some((call) => call[0] === "destroy" && call[1] === 9001));
  assert.equal(f.service.isFlying(MEMBER), null);
});

test("on grid: a full cargo hold sends the hull home and leaves the site in To Salvage", () => {
  const f = fixture({ freeVolume: 5 });
  f.service.poll();
  f.locks.add(7001);
  f.entities.get(7001).position = { x: 10_500, y: 0, z: 0 };
  f.service.tick();
  assert.ok(!f.calls.some((call) => call[0] === "loot"), "a stack that does not fit stays in the wreck");
  assert.equal(f.marked, null);
  assert.ok(f.calls.some((call) => call[0] === "destroy"));
  assert.equal(f.service.isFlying(MEMBER), null);
});

test("on grid: the player leaving ends the run; off grid finishes the site", () => {
  const f = fixture();
  f.service.poll();
  f.scene.sessions = new Map();
  f.service.tick();
  assert.equal(f.marked, null);
  assert.ok(f.calls.some((call) => call[0] === "destroy"));
});

test("on grid: salvage drones from the real ship's bay launch at a wreck the hull is not on", () => {
  const f = fixture({ drones: [{ typeID: 32787, quantity: 5 }] });
  f.service.poll();
  f.service.tick();
  assert.deepEqual(f.calls.find((call) => call[0] === "launch"), ["launch", 32787, 5, 7002]);
});

test("salvageWork: a member flying on grid does no off-grid run", () => {
  const { createSalvageWork } = require("../src/_secondary/playerCorporations/salvage/salvageWork");
  const work = createSalvageWork({
    fits: { describe: () => null },
    ladders: { getBranchLadder: () => [] },
    bookmarks: { listToSalvage: () => [] },
    offGrid: { salvageSite: () => ({ success: false }) },
    typeAttributes: () => ({}),
    skillLevel: () => 0,
    flyingOnGrid: (characterID) => (characterID === MEMBER ? { where: "Saisio" } : null),
  });
  assert.deepEqual(work.run({ member: { characterID: MEMBER, corporationID: CORP } }), { worked: false, note: "salvaging on grid in Saisio" });
});

test("on grid: loot keys carry the wreck's creation time (eve.js reuses wreck IDs after a reboot)", () => {
  const f = fixture();
  f.service.poll();
  f.locks.add(7001);
  f.entities.get(7001).position = { x: 10_500, y: 0, z: 0 };
  f.service.tick();
  assert.deepEqual(f.keys, ["dc-ongrid-loot:7001:1700:1"]);
});

test("on grid: once the hull has given up on the wrecks left, the site moves to Salvaged", () => {
  const f = fixture();
  f.service.poll();
  f.service.tick(); // goes for 7001, never gets a lock
  f.advance(WRECK_TIMEOUT_MS + 1);
  f.service.tick(); // gives up on 7001
  f.service.tick(); // goes for 7002
  f.advance(WRECK_TIMEOUT_MS + 1);
  f.service.tick(); // gives up on 7002
  f.service.tick();
  assert.ok(f.calls.some((call) => call[0] === "destroy"), "the hull leaves");
  assert.deepEqual(f.marked, { corporationID: CORP, bookmarkIDs: [BOOKMARK.bookmarkID] }, "given up: Salvaged, not tried again");
  assert.equal(f.service.isFlying(MEMBER), null);
});

test("on grid: a drone-only ship leaves its looted wreck to its drones and waits for them", () => {
  const f = fixture({ fitted: [], drones: [{ typeID: 32787, quantity: 1 }], droneEntityIDs: [8001] });
  f.entities.delete(7002);
  f.entities.set(8001, { itemID: 8001, droneSalvage: { targetID: 7001 } });
  f.service.poll();
  f.locks.add(7001);
  f.entities.get(7001).position = { x: 10_500, y: 0, z: 0 };
  f.service.tick(); // 7001 still holds loot: no drone yet
  assert.ok(!f.calls.some((call) => call[0] === "launch"), "drones never salvage a wreck with loot in it");
  f.service.tick(); // loots 7001, no salvager: leaves it to the drone
  assert.deepEqual(f.calls.filter((call) => call[0] === "loot"), [["loot", MEMBER, 7001, 1]]);
  f.service.tick(); // launches its drone at the looted 7001
  assert.deepEqual(f.calls.find((call) => call[0] === "launch"), ["launch", 32787, 1, 7001]);
  assert.ok(!f.calls.some((call) => call[0] === "destroy"), "the drone is still salvaging 7001");
  f.entities.delete(7001); // the drone salvaged it
  f.service.tick();
  assert.deepEqual(f.marked, { corporationID: CORP, bookmarkIDs: [BOOKMARK.bookmarkID] });
});

test("on grid: a drone launch that fails is tried again later", () => {
  const f = fixture({ drones: [{ typeID: 32787, quantity: 1 }] });
  f.setLaunchOk(false);
  f.service.poll();
  f.service.tick();
  f.service.tick();
  assert.equal(f.calls.filter((call) => call[0] === "launch").length, 1, "not retried every tick");
  f.setLaunchOk(true);
  f.advance(61 * 1000);
  f.service.tick();
  f.service.tick();
  assert.equal(f.calls.filter((call) => call[0] === "launch").length, 2, "retried once, then launched");
});

function memoryLedger() {
  const rows = new Map();
  return {
    rows,
    list: () => [...rows.values()],
    save: (entry) => rows.set(`${entry.corporationID}/${entry.characterID}`, JSON.parse(JSON.stringify(entry))),
    remove: (entry) => rows.delete(`${entry.corporationID}/${entry.characterID}`),
  };
}

test("on grid: a run is saved while it flies and dropped once banked", () => {
  const ledger = memoryLedger();
  const f = fixture({ ledger });
  f.service.poll();
  assert.deepEqual([...ledger.rows.values()], [{ corporationID: CORP, characterID: MEMBER, name: f.crew.name, shipItemID: SHIP, startCargo: [[111, 5]], systemID: SYSTEM }]);
  f.scene.sessions = new Map();
  for (let i = 0; i < 5 && !f.calls.some((call) => call[0] === "destroy"); i += 1) f.service.tick();
  assert.ok(f.calls.some((call) => call[0] === "destroy"), "player left: the hull leaves");
  assert.equal(ledger.rows.size, 0);
});

test("on grid: the haul is banked for the system the run was in, and a restart's saved run keeps it", () => {
  const f = fixture();
  f.service.poll();
  f.locks.add(7001);
  f.entities.get(7001).position = { x: 10_500, y: 0, z: 0 };
  f.service.tick();
  f.service.tick();
  f.entities.delete(7001);
  f.entities.delete(7002);
  f.service.tick();
  const banks = f.calls.filter((call) => call[0] === "bankSystem");
  assert.ok(banks.length > 0);
  assert.ok(banks.every((call) => call[1] === SYSTEM), "the bank gets the run's system, so the closest office is chosen");
  const ledger = memoryLedger();
  ledger.save({ corporationID: CORP, characterID: MEMBER, name: "Salvager", shipItemID: SHIP, startCargo: [[111, 5]], systemID: 30000999 });
  const g = fixture({ ledger, cargoBefore: [[111, 7]] });
  g.scene.sessions = new Map();
  g.service.poll();
  assert.deepEqual(g.calls.filter((call) => call[0] === "bankSystem"), [["bankSystem", 30000999]]);
});

test("on grid: after a restart mid-run, what the run had looted is banked", () => {
  const ledger = memoryLedger();
  // Saved before the restart: the ship held 5 of 111; the run looted 2 more
  // of 111 and a new stack 201.
  ledger.save({ corporationID: CORP, characterID: MEMBER, name: "Salvager", shipItemID: SHIP, startCargo: [[111, 5]] });
  const f = fixture({ ledger, cargoBefore: [[111, 7], [201, 2]] });
  f.scene.sessions = new Map(); // nobody in the system: no new run
  f.service.poll();
  assert.deepEqual(f.calls.filter((call) => call[0] === "bank"), [["bank", 111, 2], ["bank", 201, 2]]);
  assert.equal(ledger.rows.size, 0);
  f.service.poll();
  assert.equal(f.calls.filter((call) => call[0] === "bank").length, 2, "banked once");
});

test("on grid: the run ledger keeps one run per member in the planning table", () => {
  const { createRunLedger } = require("../src/_secondary/playerCorporations/salvage/onGridWiring");
  const { createTableRepo } = require("../src/_secondary/playerCorporations/adapters/tableRepo");
  const tables = new Map();
  const walk = (name, pathArg, make) => {
    if (!tables.has(name)) tables.set(name, {});
    const parts = pathArg.split("/").filter(Boolean);
    let node = tables.get(name);
    for (const part of parts.slice(0, -1)) {
      if (!node[part]) {
        if (!make) return { node: null, key: null };
        node[part] = {};
      }
      node = node[part];
    }
    return { node, key: parts[parts.length - 1] };
  };
  const gameStore = {
    tableExists: (name) => tables.has(name),
    ensureTable: (name) => tables.set(name, {}),
    read: (name, pathArg) => {
      const { node, key } = walk(name, pathArg, false);
      return node && key in node ? { success: true, data: node[key] } : { success: false, errorMsg: "NOT_FOUND" };
    },
    write: (name, pathArg, value) => {
      const { node, key } = walk(name, pathArg, true);
      node[key] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (name, pathArg) => {
      const { node, key } = walk(name, pathArg, false);
      if (node) delete node[key];
      return { success: true };
    },
  };
  const ledger = createRunLedger(createTableRepo(gameStore, { table: "planning" }), "planning");
  assert.deepEqual(ledger.list(), [], "an empty table reads as no runs");
  const entry = { corporationID: CORP, characterID: MEMBER, name: "Salvager", shipItemID: SHIP, startCargo: [[111, 5]] };
  ledger.save(entry);
  ledger.save({ ...entry, startCargo: [[111, 6]] });
  assert.deepEqual(ledger.list(), [{ ...entry, startCargo: [[111, 6]] }], "one run per member");
  ledger.remove(entry);
  assert.deepEqual(ledger.list(), []);
});

test("on grid: moving to the next wreck drops the lock on the one left", () => {
  const f = fixture();
  f.service.poll();
  f.service.tick(); // after 7001
  f.locks.add(7001);
  f.advance(WRECK_TIMEOUT_MS + 1);
  f.service.tick(); // 7001 given up
  f.service.tick(); // after 7002
  assert.deepEqual(f.calls.filter((call) => call[0] === "unlock"), [["unlock", 7001]]);
  assert.ok(!f.locks.has(7001));
});

test("on grid: a hull killed in space books the member's loss after banking, and the site stays in To Salvage", () => {
  const losses = [];
  const f = fixture({ hullLost: (loss) => losses.push(loss) });
  f.service.poll();
  f.service.tick();
  f.entities.delete(9001); // killed: the scene no longer has the hull
  f.service.tick();
  assert.equal(f.service.isFlying(MEMBER), null);
  assert.equal(losses.length, 1);
  assert.equal(losses[0].characterID, MEMBER);
  assert.equal(losses[0].corporationID, CORP);
  assert.equal(losses[0].systemID, SYSTEM);
  assert.equal(losses[0].entityID, 9001);
  assert.equal(losses[0].shipItemID, SHIP, "the salvage ship is lost, not the member's active hull");
  assert.equal(losses[0].scene, f.scene);
  assert.equal(f.marked, null, "a lost hull leaves the site for a later run");
});

test("on grid: a normal departure books no loss", () => {
  const losses = [];
  const f = fixture({ hullLost: (loss) => losses.push(loss) });
  f.service.poll();
  f.entities.delete(7001);
  f.entities.delete(7002);
  f.service.tick();
  f.service.tick();
  assert.deepEqual(losses, []);
});

test("on grid: a loss booking that throws does not break the run's end", () => {
  const f = fixture({ hullLost: () => { throw new Error("books closed"); } });
  f.service.poll();
  f.service.tick();
  f.entities.delete(9001);
  assert.doesNotThrow(() => f.service.tick());
  assert.equal(f.service.isFlying(MEMBER), null);
});
