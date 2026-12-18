"use strict";

require("./helpers/testEnv")();

// Center hauls (playerCorporations/jobs/centerHauls; operation centers step 7). Fakes stand
// in for the member reader, the item store, the hold profile's eve.js
// functions (as test/holdProfile.test.js) and the member service.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCenterHauls, kindOf } = require("../src/_secondary/playerCorporations/jobs/centerHauls");
const { TRIP_BASE_MS, TRIP_PER_JUMP_MS, createCouriers } = require("../src/_secondary/playerCorporations/jobs/couriers");
const { createHoldProfile } = require("../src/_secondary/playerCorporations/ships/holdProfile");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");

const CORP = 98000001;
const S1 = 60000001;
const S2 = 60000002;
const OFFICE1 = 1001;
const OFFICE2 = 1002;
const SYSTEM = { [S1]: 10, [S2]: 12 };
const VELDSPAR = 1230;
const ICE = 16262;
const GAS = 25268;
const TRITANIUM = 34;
const SALVAGE = 25590;
const BADGER_PACKAGED = 648;
const MODULE = 2048;
const CONTAINER = 3293;
const MIASMOS = 1002;
const TAYRA = 1003;
const BIG_MODULE = 9100;

// typeID -> record as wiring's typeOf gives it.
const TYPES = {
  [VELDSPAR]: { volume: 0.1, groupID: 462, categoryID: 25, name: "Veldspar" },
  [ICE]: { volume: 1000, groupID: 465, categoryID: 25, name: "Blue Ice" },
  [GAS]: { volume: 10, groupID: 711, categoryID: 2, name: "Fullerite" },
  [TRITANIUM]: { volume: 0.01, groupID: 18, categoryID: 4, name: "Tritanium" },
  [SALVAGE]: { volume: 0.01, groupID: 754, categoryID: 4, name: "Armor Plates" },
  [BADGER_PACKAGED]: { volume: 50000, packagedVolume: 20000, groupID: 28, categoryID: 6, name: "Badger" },
  [MODULE]: { volume: 5, groupID: 60, categoryID: 7, name: "Damage Control" },
  [BIG_MODULE]: { volume: 1000, groupID: 61, categoryID: 7, name: "Big Thing" },
  [CONTAINER]: { volume: 1000, groupID: 12, categoryID: 2, name: "Cargo Container" },
};

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

// Hull type -> holds, as test/holdProfile.test.js: cargo and a mining hold.
const HULLS = { [MIASMOS]: { cargo: 550, 134: 42000 }, [TAYRA]: { cargo: 7300 } };
function holdProfile() {
  return createHoldProfile({
    buildShipResourceState: (charID, ship) => {
      const hull = HULLS[ship.typeID];
      return { cargoCapacity: hull.cargo, generalMiningHoldCapacity: hull[134] || 0, attributes: {} };
    },
    holdDefinitions: [{ key: "generalMining", flagID: 134, attributeIDs: [1556], managedBy: "mining" }],
    miningHoldCapacity: (state) => state.generalMiningHoldCapacity || 0,
    isMiningHoldItemAllowed: (typeID) => [VELDSPAR, ICE, GAS].includes(typeID),
    requiredSkillsOf: () => [],
    typeOf: (typeID) => (HULLS[typeID] ? { capacity: HULLS[typeID].cargo } : null),
    log: { warn() {}, info() {} },
  });
}

// One world: a clock, items in the offices, members, and what happened.
function world({ members, items = [] } = {}) {
  const clock = { t: 1_700_000_000_000 };
  const repo = memRepo();
  const itemRows = new Map(items.map((item) => [item.itemID, { ownerID: CORP, singleton: 0, ...item }]));
  const transfers = { applied: [], calls: 0 };
  const done = new Set();
  const state = { ambiguousOnce: false, refuse: new Set() };
  const hullCalls = [];
  const relocations = [];
  const lost = new Set();
  const memberList = members || [{
    memberID: 1, career: "industrialist", sub: "hauler", docked: true, homeStationID: S1, activeHullID: "old", skills: {},
    hulls: [{ hullID: "h-tayra", typeID: TAYRA, itemID: 501 }],
  }];
  const deps = () => ({
    readMembers: () => memberList.map((member) => ({ ...member })),
    holdProfile: holdProfile(),
    listOfficeItem: (itemID) => (itemRows.has(itemID) ? { ...itemRows.get(itemID) } : null),
    transferItem: (request) => {
      transfers.calls += 1;
      if (state.refuse.has(request.itemID)) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      const first = !done.has(request.key);
      if (first) {
        done.add(request.key);
        transfers.applied.push(request);
        const item = itemRows.get(request.itemID);
        if (item) item.quantity -= request.quantity;
      }
      if (first && state.ambiguousOnce) {
        state.ambiguousOnce = false;
        return { success: false, ambiguous: true, errorMsg: "unknown outcome" };
      }
      return { success: true, duplicate: !first };
    },
    officeByID: (corpID, officeID) => {
      if (lost.has(officeID)) return null;
      const stationID = officeID === OFFICE1 ? S1 : officeID === OFFICE2 ? S2 : 0;
      return stationID ? { officeID, stationID, solarSystemID: SYSTEM[stationID] } : null;
    },
    divisionFlag: (corpID, kind) => (["ore", "minerals", "salvage"].includes(kind) ? 115 : 116),
    typeOf: (typeID) => TYPES[typeID] || { volume: 1 },
    jumps: (from, to) => Math.abs(from - to),
    systemOf: (stationID) => SYSTEM[stationID] || 0,
    hullsAt: (member, stationID) => (Number(stationID) === S1 ? member.hulls : []),
    setActiveHull: (memberID, hullID, expected) => {
      hullCalls.push({ memberID, hullID, expected });
      return { success: true };
    },
    relocateHauler: (memberID, stationID, hullID) => {
      relocations.push({ memberID, stationID, hullID });
      return { success: true };
    },
    stationName: (id) => `station ${id}`,
    repo,
    table: "t",
    now: () => clock.t,
    log: { warn() {} },
  });
  return {
    clock, repo, itemRows, transfers, state, hullCalls, relocations, lost, members: memberList, deps,
    make: () => createCenterHauls(deps()),
    // The module again from the saved rows: a restart.
    restart: () => createCenterHauls(deps()),
    record: (deliveryID) => repo.rows[`/deliveries/${CORP}/${deliveryID}`] || null,
  };
}

const lineOf = (itemID, typeID, quantity) => ({ itemID, typeID, quantity });
const oreItems = () => [{ itemID: 11, typeID: VELDSPAR, quantity: 100000 }];

test("kindOf sorts ore, ice, gas, minerals, salvage, ships, modules and containers", () => {
  assert.equal(kindOf({ categoryID: 25, groupID: 462 }), "ore");
  assert.equal(kindOf({ categoryID: 25, groupID: 465 }), "ore"); // ice
  assert.equal(kindOf({ categoryID: 2, groupID: 711 }), "ore"); // gas cloud, by its group
  assert.equal(kindOf({ categoryID: 4, groupID: 18 }), "minerals");
  assert.equal(kindOf({ categoryID: 4, groupID: 423 }), "minerals"); // ice product
  assert.equal(kindOf({ categoryID: 4, groupID: 754 }), "salvage");
  assert.equal(kindOf({ categoryID: 6, groupID: 28, singleton: 0 }), "ships");
  assert.equal(kindOf({ categoryID: 6, groupID: 28, singleton: 1 }), "assembledShip");
  assert.equal(kindOf({ categoryID: 7, groupID: 60 }), "items");
  assert.equal(kindOf({ categoryID: 2, groupID: 12, singleton: 1 }), "container");
  assert.equal(kindOf({ categoryID: 2, groupID: 12, singleton: 0 }), "items");
});

test("create refuses mixed kinds, assembled ships, containers, the same office and a missing office", () => {
  const w = world({ items: [...oreItems(), { itemID: 12, typeID: MODULE, quantity: 5 }, { itemID: 13, typeID: BADGER_PACKAGED, quantity: 1, singleton: 1 },
    { itemID: 14, typeID: CONTAINER, quantity: 1, singleton: 1 }, { itemID: 15, typeID: BADGER_PACKAGED, quantity: 2 }] });
  const hauls = w.make();
  const base = { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, reason: "test" };
  assert.equal(hauls.create(CORP, { ...base, lines: [lineOf(11, VELDSPAR, 10), lineOf(12, MODULE, 1)] }).errorMsg, "CENTER_HAUL_MIXED_KIND");
  assert.equal(hauls.create(CORP, { ...base, kind: "ships", lines: [lineOf(13, BADGER_PACKAGED, 1)] }).errorMsg, "CENTER_HAUL_ASSEMBLED_SHIP");
  assert.equal(hauls.create(CORP, { ...base, kind: "items", lines: [lineOf(14, CONTAINER, 1)] }).errorMsg, "CENTER_HAUL_CONTAINER");
  assert.equal(hauls.create(CORP, { ...base, toOfficeID: OFFICE1, lines: [lineOf(11, VELDSPAR, 1)] }).errorMsg, "CENTER_HAUL_SAME_OFFICE");
  assert.equal(hauls.create(CORP, { ...base, toOfficeID: 9999, lines: [lineOf(11, VELDSPAR, 1)] }).errorMsg, "CENTER_HAUL_NO_OFFICE");
  assert.equal(hauls.create(CORP, { ...base, kind: "bogus", lines: [lineOf(11, VELDSPAR, 1)] }).errorMsg, "CENTER_HAUL_KIND_UNKNOWN");
  const ok = hauls.create(CORP, { ...base, lines: [lineOf(11, VELDSPAR, 10)] });
  assert.equal(ok.success, true);
  assert.equal(ok.data.stage, "waiting");
  assert.equal(w.record(ok.data.deliveryID).priority, "normal");
  const ships = hauls.create(CORP, { ...base, kind: "ships", lines: [lineOf(15, BADGER_PACKAGED, 2)] });
  assert.equal(ships.success, true);
});

test("a Miasmos takes the ore over a Tayra, and modules wait for a cargo hull", () => {
  const miasmos = { hullID: "h-miasmos", typeID: MIASMOS, itemID: 500 };
  const tayra = { hullID: "h-tayra", typeID: TAYRA, itemID: 501 };
  const w = world({ items: [...oreItems(), { itemID: 12, typeID: BIG_MODULE, quantity: 3 }],
    members: [{ memberID: 1, career: "industrialist", sub: "hauler", docked: true, homeStationID: S1, activeHullID: "old", skills: {}, hulls: [tayra, miasmos] }] });
  const hauls = w.make();
  // 20,000 m3 of ore: the Miasmos mining hold takes it all, the Tayra only 7,300.
  const ore = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 200000)] });
  hauls.tick(CORP);
  assert.equal(w.record(ore.data.deliveryID).hullID, "h-miasmos");
  assert.equal(w.record(ore.data.deliveryID).stage, "outbound");
  assert.deepEqual(w.hullCalls[0], { memberID: 1, hullID: "h-miasmos", expected: undefined });

  // A Miasmos alone (550 m3 cargo) cannot take a 1,000 m3 module: it waits, with a note.
  const w2 = world({ items: [{ itemID: 12, typeID: BIG_MODULE, quantity: 3 }],
    members: [{ memberID: 1, career: "industrialist", sub: "hauler", docked: true, homeStationID: S1, activeHullID: "old", skills: {}, hulls: [miasmos] }] });
  const h2 = w2.make();
  const modules = h2.create(CORP, { kind: "items", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(12, BIG_MODULE, 3)] });
  h2.tick(CORP);
  assert.equal(w2.record(modules.data.deliveryID).stage, "waiting");
  assert.match(h2.describe(CORP).info[0], /No free Hauler has a hold for items at station 60000001/);
  // With a cargo hull in the member's hangar the same delivery goes out.
  w2.members[0].hulls = [miasmos, tayra];
  h2.tick(CORP);
  assert.equal(w2.record(modules.data.deliveryID).hullID, "h-tayra");
});

test("urgent goes before normal before leftover, and a leftover waits while a normal one can be carried", () => {
  const w = world({ items: [...oreItems(), { itemID: 12, typeID: TRITANIUM, quantity: 1000 }, { itemID: 13, typeID: SALVAGE, quantity: 1000 }] });
  const hauls = w.make();
  const make = (kind, itemID, typeID, priority) => {
    const created = hauls.create(CORP, { kind, priority, fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(itemID, typeID, 10)] });
    w.clock.t += 1000;
    return created.data.deliveryID;
  };
  const leftover = make("ore", 11, VELDSPAR, "leftover");
  const normal = make("minerals", 12, TRITANIUM, "normal");
  const urgent = make("salvage", 13, SALVAGE, "urgent");
  hauls.tick(CORP);
  assert.equal(w.record(urgent).stage, "outbound");
  assert.equal(w.record(normal).stage, "waiting");
  assert.equal(w.record(leftover).stage, "waiting");
  const fly = () => {
    w.clock.t += TRIP_BASE_MS + 2 * TRIP_PER_JUMP_MS;
    hauls.tick(CORP); // loaded, inbound
    w.clock.t += TRIP_BASE_MS + 2 * TRIP_PER_JUMP_MS;
    hauls.tick(CORP); // unloaded, a new one taken
  };
  w.members[0].activeHullID = "old";
  fly();
  assert.equal(w.record(urgent), null);
  assert.equal(w.record(normal).stage, "outbound");
  assert.equal(w.record(leftover).stage, "waiting");
  fly();
  assert.equal(w.record(leftover).stage, "outbound");
});

test("a leftover is taken when no Hauler could carry the waiting normal delivery", () => {
  const w = world({ items: [{ itemID: 11, typeID: BIG_MODULE, quantity: 20 }, { itemID: 12, typeID: TRITANIUM, quantity: 1000 }] });
  const hauls = w.make();
  // 20 x 1,000 m3 > nothing: the Tayra's 7,300 m3 does take part of it, so use a type with no volume room: a Miasmos-only pilot.
  w.members[0].hulls = [{ hullID: "h-miasmos", typeID: MIASMOS, itemID: 500 }];
  const normal = hauls.create(CORP, { kind: "items", priority: "normal", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, BIG_MODULE, 20)] });
  const leftover = hauls.create(CORP, { kind: "minerals", priority: "leftover", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(12, TRITANIUM, 100)] });
  hauls.tick(CORP);
  assert.equal(w.record(normal.data.deliveryID).stage, "waiting");
  assert.equal(w.record(leftover.data.deliveryID).stage, "outbound");
});

test("a restart at any stage resumes and never moves a stack twice", () => {
  const w = world({ items: [...oreItems(), { itemID: 12, typeID: VELDSPAR, quantity: 500 }] });
  w.restart().create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000), lineOf(12, VELDSPAR, 500)] });
  const [id] = Object.keys(w.repo.rows).filter((path) => path.startsWith("/deliveries/")).map((path) => path.split("/").pop());
  w.restart().tick(CORP);
  assert.equal(w.record(id).stage, "outbound");
  w.restart().tick(CORP); // too early: nothing changes
  assert.equal(w.record(id).stage, "outbound");
  w.clock.t += TRIP_BASE_MS;
  w.restart().tick(CORP);
  assert.equal(w.record(id).stage, "inbound");
  assert.equal(w.record(id).carried.length, 2);
  assert.equal(w.transfers.calls, 0, "nothing moves before unloading");
  // The first move's outcome is unknown: the stage stays, the retry keeps the key.
  w.state.ambiguousOnce = true;
  w.clock.t += 2 * TRIP_PER_JUMP_MS + TRIP_BASE_MS;
  w.restart().tick(CORP);
  assert.equal(w.record(id).stage, "unloading");
  assert.deepEqual(w.record(id).moved, {});
  w.restart().tick(CORP);
  assert.equal(w.record(id), null);
  assert.equal(w.transfers.applied.length, 2);
  assert.deepEqual(w.transfers.applied.map((request) => [request.itemID, request.quantity, request.locationID, request.flagID, request.key]), [
    [11, 1000, OFFICE2, 115, `haul:${CORP}:${id}:11`],
    [12, 500, OFFICE2, 115, `haul:${CORP}:${id}:12`],
  ]);
  w.restart().tick(CORP);
  assert.equal(w.transfers.applied.length, 2);
  assert.equal(w.relocations.length, 1);
});

test("a restart caught after the last move closes the delivery once", () => {
  const w = world({ items: oreItems() });
  const hauls = w.make();
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  const id = created.data.deliveryID;
  hauls.tick(CORP);
  w.clock.t += TRIP_BASE_MS;
  hauls.tick(CORP);
  const saved = w.record(id);
  w.repo.rows[`/deliveries/${CORP}/${id}`] = { ...saved, stage: "done", moved: { 11: true }, doneAtMs: w.clock.t };
  w.clock.t += 1;
  w.restart().tick(CORP);
  assert.equal(w.record(id), null);
  assert.equal(w.transfers.calls, 0);
  assert.equal(w.repo.rows[`/deliveryLog/${CORP}`].lines.length, 1);
  assert.equal(w.repo.rows[`/deliveryLog/${CORP}`].lines[0].stage, "done");
});

test("a shrunk stack loads what is left, a vanished stack is noted, nothing left fails the delivery", () => {
  const w = world({ items: [{ itemID: 11, typeID: VELDSPAR, quantity: 1000 }, { itemID: 12, typeID: VELDSPAR, quantity: 500 }] });
  const hauls = w.make();
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000), lineOf(12, VELDSPAR, 500)] });
  const id = created.data.deliveryID;
  hauls.tick(CORP);
  w.itemRows.get(11).quantity = 300; // shrunk meanwhile
  w.itemRows.delete(12); // gone meanwhile
  w.clock.t += TRIP_BASE_MS;
  hauls.tick(CORP);
  assert.deepEqual(w.record(id).carried.map((row) => [row.itemID, row.quantity]), [[11, 300]]);
  assert.match(w.record(id).note, /item 12 is gone/);

  // Nothing left at all: failed, the pilot goes back to its ship, nothing moved.
  const w2 = world({ items: [{ itemID: 11, typeID: VELDSPAR, quantity: 1000 }] });
  const h2 = w2.make();
  const c2 = h2.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  h2.tick(CORP);
  w2.itemRows.delete(11);
  w2.clock.t += TRIP_BASE_MS;
  h2.tick(CORP);
  assert.equal(w2.record(c2.data.deliveryID), null);
  const logged = w2.repo.rows[`/deliveryLog/${CORP}`].lines[0];
  assert.equal(logged.stage, "failed");
  assert.match(logged.note, /gone/);
  assert.equal(w2.transfers.calls, 0);
  assert.equal(w2.relocations.length, 0);
  assert.deepEqual(w2.hullCalls[w2.hullCalls.length - 1], { memberID: 1, hullID: "old", expected: "h-tayra" });
});

test("a stack that left the source office is never pulled back: a player's hangar, a fit, the destination", () => {
  const PLAYER = 90000123;
  const at = (itemID, quantity) => ({ itemID, typeID: VELDSPAR, quantity, locationID: OFFICE1, flagID: 115 });
  const w = world({ items: [at(11, 500), at(12, 500), at(13, 500), at(14, 500), at(15, 500)] });
  const hauls = w.make();
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2,
    lines: [11, 12, 13, 14, 15].map((itemID) => lineOf(itemID, VELDSPAR, 500)) });
  const id = created.data.deliveryID;
  hauls.tick(CORP);
  // Before loading: a director takes stack 15 to their personal hangar.
  Object.assign(w.itemRows.get(15), { ownerID: PLAYER, locationID: S1, flagID: 4 });
  w.clock.t += TRIP_BASE_MS;
  hauls.tick(CORP);
  assert.equal(w.record(id).stage, "inbound");
  assert.deepEqual(w.record(id).carried.map((row) => row.itemID), [11, 12, 13, 14]);
  // On the way: stack 11 to a director's own hangar, 12 into a ship's cargo,
  // 13 already in the destination office (a move a restart cut off).
  Object.assign(w.itemRows.get(11), { ownerID: PLAYER, locationID: S1, flagID: 4 });
  Object.assign(w.itemRows.get(12), { locationID: 777000 });
  Object.assign(w.itemRows.get(13), { locationID: OFFICE2 });
  w.clock.t += 2 * TRIP_PER_JUMP_MS + TRIP_BASE_MS;
  hauls.tick(CORP);
  assert.equal(w.record(id), null, "the delivery closes");
  assert.deepEqual(w.transfers.applied.map((request) => request.itemID), [14], "only the stack still in the source office moves");
  assert.equal(w.itemRows.get(11).ownerID, PLAYER, "the player keeps their stack");
  const logged = w.repo.rows[`/deliveryLog/${CORP}`].lines[0];
  assert.equal(logged.stage, "done");
  assert.match(logged.note, /item 15 is gone/);
  assert.match(logged.note, /item 11 moved away/);
  assert.match(logged.note, /item 12 moved away/);
  assert.doesNotMatch(logged.note, /item 13/);
});

test("the boarded hull is flying and a Hauler on a delivery is not free for couriers or batches", async () => {
  const w = world({ items: oreItems() });
  const hauls = w.make();
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  assert.equal(hauls.isHauling(CORP, 1), false);
  hauls.tick(CORP);
  assert.equal(hauls.isFlying(CORP, 1, "h-tayra"), true);
  assert.equal(hauls.isFlying(CORP, 1, "old"), false);
  assert.equal(hauls.isFlying(CORP, 2, "h-tayra"), false);
  assert.equal(hauls.isHauling(CORP, 1), true); // what the industry worker asks
  assert.match(hauls.describeMember(CORP, 1), /hauling ore/);

  // A courier contract finds no free Hauler while the delivery runs, and takes it after.
  const contract = { contractID: 7, type: 3, status: 0, issuerID: 5, assigneeID: CORP, volume: 100, collateral: 0, reward: 10,
    startStationID: S1, endStationID: S2, startSolarSystemID: 10, endSolarSystemID: 12, dateExpiredMs: Date.now() + 86400000 };
  const attempts = [];
  const couriers = createCouriers({
    contracts: { listOpenForCorp: () => [contract], get: () => contract, accept: async () => {}, complete: async () => {} },
    standIn: { available: true, sessionFor: () => { attempts.push(1); return { success: false, errorMsg: "no session" }; } },
    readMembers: () => w.members.map((member) => ({ ...member })),
    reservations: { heldBy: () => null },
    moveItem: () => ({ success: true }),
    getItem: () => null,
    jumps: () => 2,
    walletBalance: () => 0,
    bestCargoOf: (member) => ({ hullID: member.hulls[0].hullID, typeID: TAYRA, name: "Tayra", m3: 7300 }),
    repo: w.repo,
    table: "t",
  });
  await couriers.tick(CORP);
  assert.equal(attempts.length, 0);
  assert.equal(w.repo.rows[`/courierLog/${CORP}`], undefined);
  // The delivery ends (cancelled here): its ledger hold goes with it.
  assert.equal(hauls.cancel(CORP, created.data.deliveryID).success, true);
  await couriers.tick(CORP);
  assert.equal(attempts.length, 1);
});

test("the Hauler ends at the destination with its hull and goes back to its previous ship", () => {
  const w = world({ items: oreItems() });
  const hauls = w.make();
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  hauls.tick(CORP);
  assert.equal(w.record(created.data.deliveryID).previousHullID, "old");
  w.clock.t += TRIP_BASE_MS;
  hauls.tick(CORP);
  assert.equal(hauls.isHauling(CORP, 1), true);
  w.clock.t += TRIP_BASE_MS + 2 * TRIP_PER_JUMP_MS;
  hauls.tick(CORP);
  assert.deepEqual(w.relocations, [{ memberID: 1, stationID: S2, hullID: "h-tayra" }]);
  assert.deepEqual(w.hullCalls[w.hullCalls.length - 1], { memberID: 1, hullID: "old", expected: "h-tayra" });
  assert.equal(hauls.isHauling(CORP, 1), false);
  const recent = hauls.describe(CORP).recent;
  assert.equal(recent.length, 1);
  assert.equal(recent[0].to, `station ${S2}`);
});

test("an office lost on the way keeps the delivery inbound, and describe says why", () => {
  const w = world({ items: oreItems() });
  const hauls = w.make();
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  hauls.tick(CORP);
  w.clock.t += TRIP_BASE_MS;
  hauls.tick(CORP);
  w.lost.add(OFFICE2);
  w.clock.t += TRIP_BASE_MS + 2 * TRIP_PER_JUMP_MS;
  hauls.tick(CORP);
  assert.equal(w.record(created.data.deliveryID).stage, "inbound");
  assert.match(hauls.describe(CORP).info.join("|"), /has no office/);
  w.lost.delete(OFFICE2);
  hauls.tick(CORP);
  assert.equal(w.record(created.data.deliveryID), null);
});

test("cancel frees a waiting or flying delivery but not one that is unloading", () => {
  const w = world({ items: oreItems() });
  const hauls = w.make();
  const a = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  assert.equal(hauls.cancel(CORP, a.data.deliveryID).success, true);
  assert.equal(hauls.cancel(CORP, "nope").errorMsg, "CENTER_HAUL_NOT_FOUND");
  const b = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  hauls.tick(CORP);
  assert.equal(hauls.cancel(CORP, b.data.deliveryID).success, true);
  assert.deepEqual(w.hullCalls[w.hullCalls.length - 1], { memberID: 1, hullID: "old", expected: "h-tayra" });
  assert.equal(hauls.isHauling(CORP, 1), false);
});

test("waitStats sums the waits of the last day, the day before and what waits now", () => {
  const hull = (n) => ({ hullID: `h${n}`, typeID: TAYRA, itemID: 500 + n });
  const w = world({ items: [...oreItems(), { itemID: 12, typeID: VELDSPAR, quantity: 1000 }, { itemID: 13, typeID: VELDSPAR, quantity: 1000 }],
    members: [1, 2].map((n) => ({ memberID: n, career: "industrialist", sub: "hauler", docked: true, homeStationID: S1, activeHullID: "old", skills: {}, hulls: [hull(n)] })) });
  const hauls = w.make();
  const MIN = 60000;
  const t0 = w.clock.t;
  const create = (itemID) => hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(itemID, VELDSPAR, 10)] });
  create(11);
  w.clock.t = t0 + 5 * MIN;
  create(12);
  w.clock.t = t0 + 20 * MIN;
  create(13); // created now: both Haulers are about to be busy
  hauls.tick(CORP);
  const first = hauls.waitStats(CORP);
  assert.deepEqual(first.last24h, { count: 2, avgWaitMs: 17.5 * MIN, maxWaitMs: 20 * MIN });
  assert.deepEqual(first.prev24h, { count: 0, avgWaitMs: 0, maxWaitMs: 0 });
  assert.equal(first.waitingNow, 1);
  w.clock.t = t0 + 50 * MIN;
  assert.equal(hauls.waitStats(CORP).oldestWaitingMs, 30 * MIN);
  w.clock.t = t0 + 30 * 60 * MIN;
  const later = hauls.waitStats(CORP);
  assert.equal(later.last24h.count, 0);
  assert.equal(later.prev24h.count, 2);
  assert.equal(later.prev24h.maxWaitMs, 20 * MIN);
});

test("describe stays short: at most ten of each list", () => {
  const w = world({ items: oreItems() });
  w.members.length = 0;
  const hauls = w.make();
  for (let i = 0; i < 14; i += 1) {
    hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1)], reason: "need ore" });
  }
  const view = hauls.describe(CORP);
  assert.equal(view.waiting.length, 10);
  assert.deepEqual(Object.keys(view.waiting[0]).sort(), ["from", "kind", "m3", "priority", "reason", "to", "waitingMin"]);
});

test("/corpmember haul parses its numbers and calls the delivery hook", () => {
  const { executeDevCommand, parseHaul } = require("../src/_secondary/playerCorporations/devCommands");
  assert.deepEqual(parseHaul("haul 1001 1002 34 500"), { fromOfficeID: 1001, toOfficeID: 1002, typeID: 34, quantity: 500 });
  assert.equal(parseHaul("add miner"), null);
  const calls = [];
  const deps = { devHaul: (...args) => { calls.push(args); return { success: true, data: { deliveryID: "1-1", kind: "ore", lines: [1] } }; } };
  const done = executeDevCommand({ corporationID: CORP }, "haul 1001 1002 34 500", deps);
  assert.equal(done.success, true);
  assert.deepEqual(calls, [[CORP, 1001, 1002, 34, 500]]);
  assert.match(executeDevCommand({ corporationID: CORP }, "haul 1001", deps).message, /Usage/);
  assert.equal(executeDevCommand({ corporationID: CORP }, "haul 1 2 3 4", {}).success, false);
});

test("a delivery to an office in a player structure lands in its division and the Hauler docks there", () => {
  const STRUCT = 1030000000001;
  const OFFICE3 = 1003;
  const w = world({ items: oreItems() });
  const base = w.deps();
  const deps = {
    ...base,
    officeByID: (corpID, officeID) => (officeID === OFFICE3 ? { officeID, stationID: STRUCT, solarSystemID: 12 } : base.officeByID(corpID, officeID)),
    systemOf: (stationID) => (stationID === STRUCT ? 12 : SYSTEM[stationID] || 0),
    stationName: (id) => (id === STRUCT ? "Acme - Raitaru" : `station ${id}`),
  };
  const hauls = createCenterHauls(deps);
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE3, lines: [lineOf(11, VELDSPAR, 1000)] });
  assert.equal(created.success, true);
  hauls.tick(CORP);
  w.clock.t += TRIP_BASE_MS;
  hauls.tick(CORP);
  w.clock.t += TRIP_BASE_MS + 2 * TRIP_PER_JUMP_MS;
  hauls.tick(CORP);
  // Same code path as a station: the office record is the location, the division the flag.
  assert.equal(w.transfers.applied.length, 1);
  assert.equal(w.transfers.applied[0].locationID, OFFICE3);
  assert.equal(w.transfers.applied[0].flagID, 115);
  assert.deepEqual(w.relocations, [{ memberID: 1, stationID: STRUCT, hullID: "h-tayra" }]);
  assert.equal(hauls.describe(CORP).recent[0].to, "Acme - Raitaru");
});

test("member ledger: a Hauler held by another kind is passed over; the haul hold lasts until the delivery closes", () => {
  const hauler = (memberID) => ({
    memberID, career: "industrialist", sub: "hauler", docked: true, homeStationID: S1, activeHullID: "old", skills: {},
    hulls: [{ hullID: `h-${memberID}`, typeID: TAYRA, itemID: memberID }],
  });
  const w = world({ items: oreItems(), members: [hauler(90000001), hauler(90000002)] });
  const ledger = createMemberLedger({ repo: w.repo, table: "t", now: () => w.clock.t });
  // The first Hauler is on a PI pickup: the delivery goes to the second.
  assert.equal(ledger.claim(CORP, 90000001, { kind: "pi", ref: "pi:90000001:40000001" }).success, true);
  const hauls = createCenterHauls({ ...w.deps(), ledger });
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  const id = created.data.deliveryID;
  hauls.tick(CORP);
  assert.equal(w.record(id).memberID, 90000002);
  assert.deepEqual([ledger.holder(CORP, 90000002).kind, ledger.holder(CORP, 90000002).ref], ["haul", `haul:${id}`]);
  assert.deepEqual(hauls.active(CORP).map((entry) => [entry.memberID, entry.ref]), [[90000002, `haul:${id}`]]);
  w.clock.t += TRIP_BASE_MS;
  hauls.tick(CORP);
  w.clock.t += TRIP_BASE_MS + 2 * TRIP_PER_JUMP_MS;
  hauls.tick(CORP);
  assert.equal(w.record(id), null, "delivered");
  assert.equal(ledger.isFree(CORP, 90000002), true, "released when the delivery closes");
  assert.equal(ledger.holder(CORP, 90000001).kind, "pi", "another system's hold is left alone");
});

test("member ledger: a member on a fleet op takes no center delivery", () => {
  const hauler = (memberID) => ({
    memberID, career: "industrialist", sub: "hauler", docked: true, homeStationID: S1, activeHullID: "old", skills: {},
    hulls: [{ hullID: `h-${memberID}`, typeID: TAYRA, itemID: memberID }],
  });
  const w = world({ items: oreItems(), members: [hauler(90000001), hauler(90000002)] });
  const ledger = createMemberLedger({ repo: w.repo, table: "t", now: () => w.clock.t });
  assert.equal(ledger.claim(CORP, 90000001, { kind: "op", ref: `op:${CORP}-1:90000001` }).success, true);
  const hauls = createCenterHauls({ ...w.deps(), ledger });
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  hauls.tick(CORP);
  assert.equal(w.record(created.data.deliveryID).memberID, 90000002);
  assert.equal(ledger.holder(CORP, 90000001).kind, "op", "its op hold is left alone");
});

// Work queue step 2: the deliveries as orders on the queue.
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");

function queued(w, memberList, { claimFails = new Set() } = {}) {
  const base = createMemberLedger({ repo: w.repo, table: "t", now: () => w.clock.t });
  // A claim another system won between the pass's read and the claim: the ledger still says free.
  const ledger = { ...base, claim: (corpID, memberID, request) => (claimFails.has(memberID)
    ? { success: false, errorMsg: "MEMBER_BUSY" } : base.claim(corpID, memberID, request)) };
  const infoLines = [];
  const queue = createWorkQueue({ repo: w.repo, table: "t", ledger, members: () => memberList.map((member) => ({ ...member })),
    now: () => w.clock.t, log: { warn() {}, info: (line) => infoLines.push(line) } });
  const hauls = createCenterHauls({ ...w.deps(), ledger, queue });
  return { ledger, base, queue, hauls, infoLines };
}

const tayraHauler = (memberID) => ({
  memberID, career: "industrialist", sub: "hauler", docked: true, homeStationID: S1, activeHullID: "old", skills: {},
  hulls: [{ hullID: `h-${memberID}`, typeID: TAYRA, itemID: memberID }],
});

test("work queue: a waiting delivery is an order; the dispatcher gives it to a Hauler under the haul:<id> hold", async () => {
  const members = [tayraHauler(90000001)];
  const w = world({ items: oreItems(), members });
  const { base, queue, hauls, infoLines } = queued(w, members);
  const made = hauls.create(CORP, { kind: "ore", priority: "urgent", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)], reason: "hub out of ore" });
  const id = made.data.deliveryID;
  hauls.tick(CORP);
  // tick advances and publishes; it does not assign.
  assert.equal(w.record(id).stage, "waiting");
  const [order] = queue.list(CORP);
  assert.deepEqual([order.orderID, order.type, order.priority, order.readySinceMs, order.reason],
    [`haul:${id}`, "haul", "urgent", made.data.createdAtMs, "hub out of ore"]);
  w.clock.t += 5 * 60 * 1000;
  const out = await queue.dispatch(CORP, { types: ["haul", "courier"] });
  assert.equal(out.assigned.length, 1);
  assert.equal(w.record(id).stage, "outbound");
  assert.equal(w.record(id).memberID, 90000001);
  assert.deepEqual([base.holder(CORP, 90000001).kind, base.holder(CORP, 90000001).ref], ["haul", `haul:${id}`]);
  assert.equal(base.reconcile(CORP) && base.holder(CORP, 90000001).ref, `haul:${id}`, "reconcile finds the hold backed by the delivery");
  assert.equal(queue.get(CORP, `haul:${id}`).state, "assigned");
  assert.match(infoLines.find((line) => line.startsWith("[queue]")), /haul:.* -> member 90000001 waited 5 min score 245/);
  // Once started it is not listed again.
  hauls.tick(CORP);
  assert.equal(queue.list(CORP).length, 1);
  assert.equal(queue.get(CORP, `haul:${id}`).state, "assigned");
});

test("work queue: a delivery that closes closes its order and frees the Hauler", async () => {
  const members = [tayraHauler(90000001)];
  const w = world({ items: oreItems(), members });
  const { base, queue, hauls } = queued(w, members);
  const id = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] }).data.deliveryID;
  hauls.tick(CORP);
  await queue.dispatch(CORP, { types: ["haul"] });
  w.clock.t += TRIP_BASE_MS;
  hauls.tick(CORP);
  w.clock.t += TRIP_BASE_MS + 2 * TRIP_PER_JUMP_MS;
  hauls.tick(CORP);
  assert.equal(w.record(id), null, "delivered");
  assert.equal(base.isFree(CORP, 90000001), true);
  const out = await queue.dispatch(CORP, { types: ["haul"] });
  assert.deepEqual(out.done, [`haul:${id}`]);
  assert.deepEqual(queue.list(CORP), []);
  // A cancelled delivery leaves the queue the same way: waiting, then gone.
  const cancelled = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 10)] }).data.deliveryID;
  hauls.tick(CORP);
  assert.equal(queue.list(CORP).length, 1);
  hauls.cancel(CORP, cancelled);
  hauls.tick(CORP);
  assert.deepEqual(queue.list(CORP), []);
});

test("work queue: urgent goes before a normal one that waited less than the head start; held Haulers are passed over", async () => {
  const members = [tayraHauler(90000001), tayraHauler(90000002)];
  const w = world({ items: oreItems(), members });
  const { base, queue, hauls } = queued(w, members);
  assert.equal(base.claim(CORP, 90000001, { kind: "pi", ref: "pi:90000001:40000001" }).success, true);
  const normal = hauls.create(CORP, { kind: "ore", priority: "normal", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 10)] }).data.deliveryID;
  w.clock.t += 60 * 60 * 1000;
  const urgent = hauls.create(CORP, { kind: "ore", priority: "urgent", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 20)] }).data.deliveryID;
  hauls.tick(CORP);
  await queue.dispatch(CORP, { types: ["haul"] });
  assert.equal(w.record(urgent).memberID, 90000002, "the only free Hauler takes the urgent one");
  assert.equal(w.record(normal).stage, "waiting");
  assert.equal(base.holder(CORP, 90000001).kind, "pi", "another system's hold is left alone");
});

test("work queue: a failed ledger claim passes over that Hauler, not the delivery", async () => {
  const members = [tayraHauler(90000001), tayraHauler(90000002)];
  const w = world({ items: oreItems(), members });
  const { queue, hauls } = queued(w, members, { claimFails: new Set([90000001]) });
  const id = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 10)] }).data.deliveryID;
  hauls.tick(CORP);
  await queue.dispatch(CORP, { types: ["haul"] });
  assert.equal(w.record(id).memberID, 90000002);
});

test("a failed ledger claim passes over that Hauler, not the delivery, without a queue too", () => {
  const members = [tayraHauler(90000001), tayraHauler(90000002)];
  const w = world({ items: oreItems(), members });
  const base = createMemberLedger({ repo: w.repo, table: "t", now: () => w.clock.t });
  const ledger = { ...base, claim: (corpID, memberID, request) => (memberID === 90000001
    ? { success: false, errorMsg: "MEMBER_BUSY" } : base.claim(corpID, memberID, request)) };
  const hauls = createCenterHauls({ ...w.deps(), ledger });
  const first = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 10)] }).data.deliveryID;
  hauls.tick(CORP);
  assert.equal(w.record(first).memberID, 90000002);
});

test("work queue: a delivery no Hauler's hold takes is shown with the reason", async () => {
  // A Miasmos alone (550 m3 cargo) cannot take a 1,000 m3 module.
  const members = [{ ...tayraHauler(90000001), hulls: [{ hullID: "h-miasmos", typeID: MIASMOS, itemID: 500 }] }];
  const w = world({ items: [{ itemID: 12, typeID: BIG_MODULE, quantity: 3 }], members });
  const { queue, hauls } = queued(w, members);
  hauls.create(CORP, { kind: "items", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(12, BIG_MODULE, 3)] });
  hauls.tick(CORP);
  await queue.dispatch(CORP, { types: ["haul"] });
  assert.deepEqual(hauls.describe(CORP).info, [`No free Hauler has a hold for items at station ${S1}`]);
});

test("work queue priorities: fuel under 7 days urgent with the days in the reason, over 7 days normal", () => {
  const members = [tayraHauler(90000001)];
  const w = world({ items: oreItems(), members });
  const { queue, hauls } = queued(w, members);
  const fuel = (daysLeft) => hauls.create(CORP, { kind: "ore", priority: "normal", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)], reason: "fuel: blocks for Keepstar", daysLeft }).data.deliveryID;
  const soon = fuel(2.5);
  hauls.tick(CORP);
  let order = queue.get(CORP, `haul:${soon}`);
  assert.deepEqual([order.priority, order.reason], ["urgent", `fuel for station ${S2}: 2 days left`]);
  hauls.cancel(CORP, soon);
  const later = fuel(7.5);
  hauls.tick(CORP);
  order = queue.get(CORP, `haul:${later}`);
  assert.deepEqual([order.priority, order.reason], ["normal", "fuel: blocks for Keepstar"]);
  // The days count down while it waits: 7.5 days left is 6.5 a day later.
  w.clock.t += 24 * 60 * 60 * 1000;
  hauls.tick(CORP);
  order = queue.get(CORP, `haul:${later}`);
  assert.deepEqual([order.priority, order.reason], ["urgent", `fuel for station ${S2}: 6 days left`]);
  hauls.cancel(CORP, later);
  const dry = fuel(0.4);
  hauls.tick(CORP);
  assert.equal(queue.get(CORP, `haul:${dry}`).reason, `fuel for station ${S2}: less than a day left`);
  // No days known: nothing stored, the delivery stays as it says.
  hauls.cancel(CORP, dry);
  for (const unknown of [null, "", false]) {
    const record = hauls.create(CORP, { kind: "ore", priority: "normal", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)], reason: "fuel: blocks for Keepstar", daysLeft: unknown }).data;
    const id = record.deliveryID;
    assert.equal(record.daysLeft, undefined, `daysLeft ${JSON.stringify(unknown)} is not kept`);
    hauls.tick(CORP);
    assert.equal(queue.get(CORP, `haul:${id}`).priority, "normal");
    hauls.cancel(CORP, id);
  }
});

test("work queue priorities: ammo for a base with none of a charge is high, a base that holds some stays normal", () => {
  const members = [tayraHauler(90000001)];
  const w = world({ items: oreItems(), members });
  const { queue, hauls } = queued(w, members);
  const supply = (extra) => hauls.create(CORP, { kind: "ore", priority: "normal", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)], reason: "supply: ammo for the base", ...extra }).data;
  const none = supply({ emptyTypes: [209] });
  assert.deepEqual(none.emptyTypes, [209], "the record keeps it");
  hauls.tick(CORP);
  let order = queue.get(CORP, `haul:${none.deliveryID}`);
  assert.deepEqual([order.priority, order.reason], ["high", `ammo for station ${S2}: none on hand`]);
  hauls.cancel(CORP, none.deliveryID);
  const some = supply({});
  hauls.tick(CORP);
  order = queue.get(CORP, `haul:${some.deliveryID}`);
  assert.deepEqual([order.priority, order.reason], ["normal", "supply: ammo for the base"]);
});

test("work queue priorities: other deliveries are unchanged (an urgent one stays urgent, a leftover low, a full load normal)", () => {
  const members = [tayraHauler(90000001)];
  const w = world({ items: oreItems(), members });
  const { queue, hauls } = queued(w, members);
  const a = hauls.create(CORP, { kind: "ore", priority: "urgent", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 10)], reason: "hub out of ore", daysLeft: 1 }).data.deliveryID;
  const b = hauls.create(CORP, { kind: "ore", priority: "leftover", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 10)], reason: "waited 48 h" }).data.deliveryID;
  hauls.tick(CORP);
  assert.deepEqual([queue.get(CORP, `haul:${a}`).priority, queue.get(CORP, `haul:${a}`).reason], ["urgent", "hub out of ore"]);
  assert.equal(queue.get(CORP, `haul:${b}`).priority, "low");
});

test("work queue priorities: a kit delivery carries its ship order's priority and head start adjustment", () => {
  const members = [tayraHauler(90000001)];
  const w = world({ items: oreItems(), members });
  const { queue, hauls } = queued(w, members);
  const kit = (extra) => hauls.create(CORP, { kind: "ore", priority: "normal", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 10)], reason: "kit: Pilot A's Frigate", orderKey: "ship:90000011", ...extra }).data;
  const high = kit({ queuePriority: "high", headStartAdjustMin: -60 });
  assert.deepEqual([high.queuePriority, high.headStartAdjustMin, high.orderKey], ["high", -60, "ship:90000011"], "the record keeps it");
  hauls.tick(CORP);
  let order = queue.get(CORP, `haul:${high.deliveryID}`);
  assert.deepEqual([order.priority, order.reason, order.headStartAdjustMin], ["high", "kit: Pilot A's Frigate", -60]);
  hauls.cancel(CORP, high.deliveryID);
  const urgent = kit({ priority: "urgent", queuePriority: "urgent" });
  hauls.tick(CORP);
  order = queue.get(CORP, `haul:${urgent.deliveryID}`);
  assert.deepEqual([order.priority, order.headStartAdjustMin], ["urgent", undefined]);
  hauls.cancel(CORP, urgent.deliveryID);
  // An unknown queue priority is not kept.
  assert.equal(kit({ queuePriority: "low" }).queuePriority, undefined);
});

test("a stack merged away after its move (a restart before the line was saved) replays its key, not a 'moved away' note", () => {
  const at = (itemID, quantity) => ({ itemID, typeID: VELDSPAR, quantity, locationID: OFFICE1, flagID: 115 });
  const w = world({ items: [at(11, 500), at(12, 500)] });
  const hauls = w.make();
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 500), lineOf(12, VELDSPAR, 500)] });
  const id = created.data.deliveryID;
  hauls.tick(CORP);
  w.clock.t += TRIP_BASE_MS;
  hauls.tick(CORP);
  assert.equal(w.record(id).stage, "inbound");
  // Stack 11 was moved under its key and the drop's Stack All merged it away;
  // the server stopped before the delivery saved the line. Stack 12 vanished
  // without ever moving (its key has no record).
  const deps = w.deps();
  assert.equal(deps.transferItem({ itemID: 11, ownerID: CORP, locationID: OFFICE2, flagID: 115, quantity: 500, key: `haul:${CORP}:${id}:11` }).success, true);
  w.itemRows.delete(11);
  w.itemRows.delete(12);
  w.state.refuse.add(12);
  const callsBefore = w.transfers.calls;
  w.clock.t += 2 * TRIP_PER_JUMP_MS + TRIP_BASE_MS;
  w.restart().tick(CORP);
  assert.equal(w.record(id), null, "the delivery closes");
  assert.equal(w.transfers.calls - callsBefore, 2, "each gone stack asks its key once");
  assert.equal(w.transfers.applied.length, 1, "nothing moves twice");
  const logged = w.repo.rows[`/deliveryLog/${CORP}`].lines[0];
  assert.equal(logged.stage, "done");
  assert.match(logged.note, /item 12 moved away/);
  assert.doesNotMatch(logged.note || "", /item 11/, "the replayed move is a move, not a loss");
});

// b34 hauling in view: the trips a corp is flying, read-only, for the on-grid presence.
test("hauling in view: trips() lists the outbound and inbound legs with their systems and clock, and is read-only", () => {
  const w = world({ items: oreItems() });
  const hauls = w.restart();
  assert.deepEqual(hauls.trips(CORP), []);
  hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  assert.deepEqual(hauls.trips(CORP), [], "a waiting delivery has no pilot flying");
  const t0 = w.clock.t;
  w.restart().tick(CORP);
  const before = JSON.stringify(w.repo.rows);
  const out = w.restart().trips(CORP);
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].kind, out[0].characterID, out[0].hullID, out[0].hullTypeID, out[0].fromSystemID, out[0].toSystemID, out[0].startedAtMs, out[0].arriveAtMs],
    ["haul", 1, "h-tayra", TAYRA, SYSTEM[S1], SYSTEM[S1], t0, t0 + TRIP_BASE_MS]);
  assert.equal(JSON.stringify(w.repo.rows), before, "listing writes nothing");
  w.clock.t += TRIP_BASE_MS;
  w.restart().tick(CORP);
  const back = w.restart().trips(CORP);
  const inboundMs = TRIP_BASE_MS + TRIP_PER_JUMP_MS * Math.abs(SYSTEM[S1] - SYSTEM[S2]);
  assert.deepEqual([back[0].fromSystemID, back[0].toSystemID, back[0].arriveAtMs - back[0].startedAtMs], [SYSTEM[S1], SYSTEM[S2], inboundMs]);
  assert.equal(back[0].arriveAtMs, w.clock.t + inboundMs);
});

test("extend adds lines to a waiting delivery, merges a stack's quantity, and refuses what create refuses", () => {
  const w = world({ items: [
    { itemID: 11, typeID: VELDSPAR, quantity: 1000 }, { itemID: 12, typeID: VELDSPAR, quantity: 50 }, { itemID: 13, typeID: MODULE, quantity: 5 },
  ] });
  const hauls = w.make();
  const made = hauls.create(CORP, { kind: "ore", priority: "urgent", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 300)], reason: "r" });
  const id = made.data.deliveryID;
  const added = hauls.extend(CORP, id, [lineOf(11, VELDSPAR, 400), lineOf(12, VELDSPAR, 80)]);
  assert.equal(added.success, true);
  assert.deepEqual(w.record(id).lines, [lineOf(11, VELDSPAR, 700), lineOf(12, VELDSPAR, 50)], "merged by itemID, capped at the stack");
  assert.equal(w.record(id).stage, "waiting");
  assert.equal(hauls.extend(CORP, id, [lineOf(13, MODULE, 1)]).errorMsg, "CENTER_HAUL_MIXED_KIND");
  assert.equal(hauls.extend(CORP, id, [lineOf(11, VELDSPAR, 0)]).errorMsg, "CENTER_HAUL_LINE_INVALID");
  assert.equal(hauls.extend(CORP, id, [lineOf(99, VELDSPAR, 1)]).errorMsg, "CENTER_HAUL_ITEM_GONE");
  assert.equal(hauls.extend(CORP, id, []).errorMsg, "CENTER_HAUL_NO_LINES");
  assert.equal(hauls.extend(CORP, "nope", [lineOf(11, VELDSPAR, 1)]).errorMsg, "CENTER_HAUL_NOT_FOUND");
  // Not once it has been taken.
  w.repo.rows[`/deliveries/${CORP}/${id}`] = { ...w.record(id), stage: "outbound" };
  assert.equal(hauls.extend(CORP, id, [lineOf(11, VELDSPAR, 1)]).errorMsg, "CENTER_HAUL_NOT_WAITING");
  assert.deepEqual(w.record(id).lines, [lineOf(11, VELDSPAR, 700), lineOf(12, VELDSPAR, 50)]);
});

// 87 lane A BC7 hook (coord C1c from lane B): the haul jobs ask one registered
// hauler predicate. The default (industrialist + Hauler) is unchanged; a
// registered predicate adds a member (OR), and the job path accepts it.
test("87 BC7: a registered hauler predicate adds a member; the default is unchanged", () => {
  const { registerHaulerPredicate, clearHaulerPredicates } = require("../src/_secondary/playerCorporations/jobs/haulerPredicate");
  const miasmos = { hullID: "h-miasmos", typeID: MIASMOS, itemID: 500 };
  const w = world({ items: oreItems(),
    members: [{ memberID: 2, career: "combat", sub: null, docked: true, homeStationID: S1, activeHullID: "old", skills: {}, hulls: [miasmos] }] });
  assert.equal(w.make().fullLoad(CORP, "ore", [lineOf(11, VELDSPAR, 1000)]).haulers, 0,
    "default: a combat member does not count as a hauler");
  try {
    registerHaulerPredicate((member) => member.career === "combat");
    assert.equal(w.make().fullLoad(CORP, "ore", [lineOf(11, VELDSPAR, 1000)]).haulers, 1,
      "the registered predicate adds it (OR over predicates)");
    const hauls = w.make();
    const ore = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
    hauls.tick(CORP);
    assert.equal(w.record(ore.data.deliveryID).stage, "outbound", "the job path assigns the added member");
  } finally {
    clearHaulerPredicates();
  }
  assert.equal(w.make().fullLoad(CORP, "ore", [lineOf(11, VELDSPAR, 1000)]).haulers, 0, "cleared: default again");
  // The default member still counts with no predicate registered.
  const w2 = world();
  assert.equal(w2.make().fullLoad(CORP, "ore", [lineOf(11, VELDSPAR, 1000)]).haulers, 1);
});

test("73: a center haul flies the danger detour (never waits) and saves its jump count for the replay", () => {
  const w = world({ items: oreItems() });
  const seen = [];
  const hauls = createCenterHauls({ ...w.deps(), planTrip: (corpID, from, to) => {
    seen.push([corpID, from, to]);
    return { detoured: true, jumps: 5 };
  } });
  const created = hauls.create(CORP, { kind: "ore", priority: "normal", fromOfficeID: OFFICE2, toOfficeID: OFFICE1, lines: [lineOf(11, VELDSPAR, 10)] });
  const start = w.clock.t;
  hauls.tick(CORP);
  const outbound = w.record(created.data.deliveryID);
  assert.equal(outbound.stage, "outbound");
  assert.equal(outbound.tripJumps, 5, "the detour is recorded on the outbound leg");
  assert.equal(outbound.arriveAtMs - start, TRIP_BASE_MS + 5 * TRIP_PER_JUMP_MS);
  assert.deepEqual(seen[0].slice(1), [SYSTEM[S1], SYSTEM[S2]], "the planner was asked for the leg");
  assert.equal(hauls.trips(CORP)[0].startedAtMs, start, "the replay uses the recorded detour");
  // The loaded leg follows the same rule.
  w.clock.t = outbound.arriveAtMs;
  hauls.tick(CORP);
  const inbound = w.record(created.data.deliveryID);
  assert.equal(inbound.stage, "inbound");
  assert.equal(inbound.tripJumps, 5, "the detour is recorded on the inbound leg too");
  assert.equal(inbound.arriveAtMs - w.clock.t, TRIP_BASE_MS + 5 * TRIP_PER_JUMP_MS);
});

test("73c: a center haul hull killed inbound loses ship and carried goods once; the delivery ends failed", () => {
  // Two hulls: the ore goes to the Miasmos (500), not the member's other ship,
  // so the loss must name the hauled hull's itemID (FINAL-73c F5).
  const w = world({ items: oreItems(), members: [{ memberID: 1, career: "industrialist", sub: "hauler", docked: true, homeStationID: S1, activeHullID: "old", skills: {},
    hulls: [{ hullID: "h-tayra", typeID: TAYRA, itemID: 501 }, { hullID: "h-miasmos", typeID: MIASMOS, itemID: 500 }] }] });
  const hauls = w.make();
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 100000)] });
  hauls.tick(CORP);
  assert.equal(w.record(created.data.deliveryID).stage, "outbound", "outbound carries nothing");
  w.clock.t += TRIP_BASE_MS + 2 * TRIP_PER_JUMP_MS;
  hauls.tick(CORP);
  const loaded = w.record(created.data.deliveryID);
  assert.equal(loaded.stage, "inbound");
  assert.equal(loaded.hullID, "h-miasmos", "the Miasmos carries the ore");
  assert.ok(loaded.carried.length > 0, "the goods are on the way");
  const losses = [];
  const consumed = [];
  const lossDeps = {
    recordLoss: (request) => { losses.push(request); return { success: true }; },
    consumeItem: (itemID, quantity) => { consumed.push([itemID, quantity]); return { success: true }; },
  };
  const killed = createCenterHauls({ ...w.deps(), ...lossDeps });
  const marked = killed.markLost(CORP, `haul:${created.data.deliveryID}`, { atMs: w.clock.t, systemID: SYSTEM[S2] });
  assert.deepEqual(marked, { success: true, data: { key: `haul:${created.data.deliveryID}` } });
  assert.equal(w.record(created.data.deliveryID).lostAtMs, w.clock.t, "the marker is on the delivery's own row");
  assert.deepEqual(killed.trips(CORP), [], "a lost delivery is not drawn again");
  // A restart between the kill and the settle: a fresh module over the same row.
  // The delivery's own settle ends it: one loss under the trip key, the carried
  // goods consumed from the source office (they never left it).
  createCenterHauls({ ...w.deps(), ...lossDeps }).tick(CORP);
  assert.deepEqual(losses.map((loss) => [loss.characterID, loss.key, loss.solarSystemID]),
    [[loaded.memberID, `haul:${created.data.deliveryID}`, SYSTEM[S2]]], "one loss, under the trip's key");
  assert.equal(losses[0].hullItemID, 500, "the hauled hull's itemID, not the member's other ship");
  assert.deepEqual(consumed, loaded.carried.map((line) => [line.itemID, line.quantity]), "the carried goods are lost");
  assert.equal(w.record(created.data.deliveryID), null, "the delivery record is closed");
  assert.equal(w.transfers.applied.length, 0, "nothing was ever delivered");
  // A restart after the settle books nothing more.
  killed.tick(CORP);
  assert.equal(losses.length, 1);
});

test("73c: a center haul killed outbound loses the ship only (nothing was loaded)", () => {
  const w = world({ items: oreItems() });
  const hauls = w.make();
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 100000)] });
  hauls.tick(CORP);
  assert.equal(w.record(created.data.deliveryID).stage, "outbound");
  const losses = [];
  const consumed = [];
  const deps = {
    recordLoss: (request) => { losses.push(request); return { success: true }; },
    consumeItem: (itemID, quantity) => { consumed.push([itemID, quantity]); return { success: true }; },
  };
  createCenterHauls({ ...w.deps(), ...deps }).markLost(CORP, `haul:${created.data.deliveryID}`, { atMs: w.clock.t, systemID: SYSTEM[S1] });
  createCenterHauls({ ...w.deps(), ...deps }).tick(CORP);
  assert.deepEqual(losses.map((loss) => loss.key), [`haul:${created.data.deliveryID}`], "one loss, under the trip's key");
  assert.deepEqual(consumed, [], "the holds were empty: only the ship is lost");
  assert.equal(w.record(created.data.deliveryID), null, "the delivery record is closed");
  assert.equal(w.transfers.applied.length, 0);
});

test("73c: a center haul replayed after long downtime with a replacement hull books ONE loss (key replay)", () => {
  const w = world({ items: oreItems() });
  const hauls = w.make();
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 100000)] });
  hauls.tick(CORP);
  const id = created.data.deliveryID;
  // The kill settled once (loss booked, then the process died before close);
  // downtime outlasted the pod and the member flies a replacement hull.
  w.repo.rows[`/deliveries/${CORP}/${id}`] = { ...w.record(id), lostAtMs: w.clock.t, lostSystemID: SYSTEM[S1] };
  const losses = [];
  const again = createCenterHauls({ ...w.deps(),
    recordLoss: (request) => { losses.push(request); return { success: true }; },
    consumeItem: () => ({ success: true }),
    lastLossOf: () => ({ key: `haul:${id}` }) });
  again.tick(CORP);
  assert.equal(losses.length, 0, "the booked key is not booked again, whatever the pod state");
  assert.equal(w.record(id), null, "the delivery still ends through its settle");
});

// 87 v4 cargo park (coord C1c FINAL DECISION, D1 adapts): a parked trip pauses
// (including the 73c lost settle), the park joins the delivery record in the same
// save, and after a restart it resumes from its own stage once. The goods of a
// parked, lost hull are neither consumed nor orphaned.
test("87 v4: a parked delivery pauses, saves cargoPark, resumes once; a lost hull does not settle it while parked", () => {
  const { registerCargoParkGuard, clearCargoParkGuard } = require("../src/_secondary/playerCorporations/jobs/cargoParkGuard");
  const w = world({ items: oreItems() });
  const losses = [];
  const consumed = [];
  const resumes = [];
  const deps = { ...w.deps(),
    recordLoss: (request) => { losses.push(request); return { success: true }; },
    consumeItem: (itemID, quantity) => { consumed.push([itemID, quantity]); return { success: true }; },
    lastLossOf: () => null };
  const make = () => createCenterHauls(deps);
  const hauls = make();
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  const id = created.data.deliveryID;
  hauls.tick(CORP);                                  // outbound (default, no guard)
  w.clock.t += TRIP_BASE_MS;
  hauls.tick(CORP);                                  // loading -> inbound
  assert.equal(w.record(id).stage, "inbound", "default unchanged: the trip advances with no guard");
  assert.equal(consumed.length, 0);
  try {
    registerCargoParkGuard({
      isParked: (characterID, deliveryID) => deliveryID === id && characterID === 1
        ? { opID: 55, stationID: S1, officeID: OFFICE2 } : null,
      onResume: (characterID, deliveryID, park) => resumes.push([characterID, deliveryID, park]),
    });
    w.clock.t += 2 * TRIP_PER_JUMP_MS + TRIP_BASE_MS;
    make().tick(CORP);                               // would unload now
    const parked = w.record(id);
    assert.equal(parked.stage, "inbound", "paused before unloading");
    assert.equal(w.transfers.applied.length, 0, "nothing moved while parked");
    assert.deepEqual(parked.cargoPark, { opID: 55, stationID: S1, officeID: OFFICE2, parkedAtMs: w.clock.t },
      "the park is on the record in the same save");
    // BC2(iv), binding (R2): a hull reported lost while parked books the HULL
    // loss only - the goods stay and the trip stays open. The old code wrote
    // lostAtMs here, so the parked goods were destroyed shortly after resume.
    const killed = make().markLost(CORP, `haul:${id}`, { atMs: w.clock.t, systemID: SYSTEM[S1] });
    assert.deepEqual(killed, { success: true, data: { key: `haul:${id}`, parked: true } }, "the kill sees the park");
    const marked = w.record(id);
    assert.equal(marked.lostAtMs, undefined, "no lost marker while parked: the trip is not settled lost");
    assert.equal(marked.hullLostAtMs, w.clock.t, "the hull loss has its own marker");
    assert.equal(marked.stage, "inbound", "the trip stays in progress");
    assert.equal(marked.carried.length, 1, "carried goods stay on the record (no orphan)");
    assert.deepEqual(losses.map((loss) => [loss.key, loss.hullItemID]),
      [[`haul:${id}`, 501]], "the hull loss is booked once, under the trip key, for the hauled hull");
    assert.equal(consumed.length, 0, "no goods are consumed for a parked kill");
    assert.deepEqual(make().markLost(CORP, `haul:${id}`, { atMs: w.clock.t, systemID: SYSTEM[S1] }),
      { success: true, replayed: true }, "a replay of the kill books nothing second");
    assert.equal(losses.length, 1);
    // Restart mid-park: the field came back with the record; still paused.
    make().tick(CORP);
    assert.equal(w.record(id).stage, "inbound");
    assert.deepEqual(w.record(id).cargoPark, parked.cargoPark, "cargoPark restored from the record");
    assert.equal(losses.length, 1, "a restart books no second hull loss");
    // Resume from the rally: onResume once with the saved park, then the trip
    // delivers its goods exactly once. The hull loss already booked is not
    // booked again and nothing is consumed.
    registerCargoParkGuard({ isParked: () => null, onResume: (characterID, deliveryID, park) => resumes.push([characterID, deliveryID, park]) });
    make().tick(CORP);
    assert.deepEqual(resumes, [[1, id, parked.cargoPark]], "onResume once, with the saved park");
    assert.equal(losses.length, 1, "the hull loss is not booked again after the park clears");
    assert.equal(consumed.length, 0, "the parked goods are never consumed");
    assert.equal(w.transfers.applied.length, 1, "the goods reached the destination once");
    assert.equal(w.transfers.applied[0].locationID, OFFICE2, "at the destination office");
    assert.equal(w.record(id), null, "the delivery delivers and leaves once");
    make().tick(CORP);
    assert.equal(w.transfers.applied.length, 1, "a replay delivers nothing second");
    assert.equal(losses.length, 1, "replay books nothing second");
  } finally {
    clearCargoParkGuard();
  }
});

// Item 87 fixR12 (S1): same for center hauls - an op-held Hauler (flight claim, no ledger hold) is passed over.
test("R55 (fixR12) a center haul passes over a Hauler an op holds by its flight claim; mirror: no claim, the first takes it", () => {
  const hauler = (memberID) => ({
    memberID, career: "industrialist", sub: "hauler", docked: true, homeStationID: S1, activeHullID: "old", skills: {},
    hulls: [{ hullID: `h-${memberID}`, typeID: TAYRA, itemID: memberID }],
  });
  const flown = [];
  const flightTrip = (request) => { flown.push(request.characterID); return null; };
  const w = world({ items: oreItems(), members: [hauler(90000001), hauler(90000002)] });
  const hauls = createCenterHauls({ ...w.deps(), flightTrip, heldByOp: (memberID) => memberID === 90000001 });
  const created = hauls.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  hauls.tick(CORP);
  assert.equal(w.record(created.data.deliveryID).memberID, 90000002);
  assert.ok(!flown.includes(90000001), "no haul flight for the op's pilot");
  const w2 = world({ items: oreItems(), members: [hauler(90000001), hauler(90000002)] });
  const hauls2 = createCenterHauls({ ...w2.deps(), heldByOp: () => false });
  const c2 = hauls2.create(CORP, { kind: "ore", fromOfficeID: OFFICE1, toOfficeID: OFFICE2, lines: [lineOf(11, VELDSPAR, 1000)] });
  hauls2.tick(CORP);
  assert.equal(w2.record(c2.data.deliveryID).memberID, 90000001, "mirror");
});
