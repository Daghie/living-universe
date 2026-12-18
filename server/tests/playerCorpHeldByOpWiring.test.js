"use strict";

require("./helpers/testEnv")();

// Item 87 fixR13 (F2): the runtime wiring of `heldByOp` through buildCorpWork. R54/R55 build the couriers / center hauls
// with the dep passed in directly, so removing `...(heldByOp ? { heldByOp } : {})` from wiring.js stayed green (bite B2
// VACUOUS in FINAL-87-R12). This row builds the corp work from wiring and drives a developer center haul over two Haulers.

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { buildCorpWork } = require("../src/_secondary/playerCorporations/wiring");
const { createHoldProfile } = require("../src/_secondary/playerCorporations/ships/holdProfile");
const { createMemberLedger, PLANNING_TABLE } = require("../src/_secondary/playerCorporations/members/memberLedger");
const fakes = require("./helpers/playerCorp/piFakes");

const CORP = 98000001;
const S1 = 60000001;
const S2 = 60000002;
const SYS = { [S1]: 30000010, [S2]: 30000012 };
const OFFICE1 = 1001;
const OFFICE2 = 1002;
const VELDSPAR = 1230;
const TAYRA = 1003;
const HELD = 90000001;
const FREE = 90000002;

function withGameModules(modules, body) {
  const realLoad = Module._load;
  Module._load = function patched(request, ...rest) {
    if (typeof request === "string") {
      const normal = request.replace(/\\/g, "/");
      for (const [suffix, loaded] of Object.entries(modules)) if (normal.endsWith(suffix)) return loaded;
    }
    return realLoad.call(this, request, ...rest);
  };
  return Promise.resolve().then(body).finally(() => { Module._load = realLoad; });
}

const hauler = (memberID) => ({
  memberID, name: `Hauler ${memberID}`, career: "industrialist", sub: "hauler", docked: true, homeStationID: S1, activeHullID: "old", skills: {},
  hulls: [{ hullID: `h-${memberID}`, typeID: TAYRA, itemID: memberID }],
});

function workWith(extra) {
  const repo = fakes.memoryRepo();
  const items = new Map([[11, { itemID: 11, typeID: VELDSPAR, quantity: 100000, stacksize: 100000, ownerID: CORP, singleton: 0, locationID: OFFICE1, flagID: 115 }]]);
  for (const memberID of [HELD, FREE]) items.set(memberID, { itemID: memberID, typeID: TAYRA, ownerID: memberID, locationID: S1, singleton: 1 });
  const offices = [{ officeID: OFFICE1, stationID: S1 }, { officeID: OFFICE2, stationID: S2 }];
  const engine = {
    worldData: { getStationByID: (id) => (SYS[id] ? { stationID: id, solarSystemID: SYS[id], stationName: `Station ${id}` } : null) },
    itemStore: {
      findItemById: (id) => items.get(id) || null,
      listContainerItems: (owner, location) => [...items.values()].filter((item) => Number(item.locationID) === Number(location)),
    },
    itemTypeRegistry: { resolveItemByTypeID: (typeID) => (typeID === VELDSPAR ? { volume: 0.1, groupID: 462, categoryID: 25, name: "Veldspar" } : { volume: 1 }) },
    corporationRuntimeState: { getCorporationOffices: () => offices },
  };
  const holdProfile = createHoldProfile({
    buildShipResourceState: () => ({ cargoCapacity: 60000, generalMiningHoldCapacity: 0, attributes: {} }),
    holdDefinitions: [{ key: "generalMining", flagID: 134, attributeIDs: [1556], managedBy: "mining" }],
    miningHoldCapacity: () => 0,
    isMiningHoldItemAllowed: () => false,
    requiredSkillsOf: () => [],
    typeOf: () => ({ capacity: 60000 }),
    log: { warn() {}, info() {} },
  });
  const members = [hauler(HELD), hauler(FREE)];
  const args = {
    engine,
    getCorporationRecord: () => ({ stationID: S1 }),
    standIn: { available: true },
    readMembers: () => members.map((member) => ({ ...member })),
    holdProfile,
    setActiveHull: () => ({ success: true }),
    wallets: { getBalance: () => 1e9 },
    divisions: { flagFor: () => 115 },
    surplusSales: null,
    listIndustryStacks: () => [],
    planningRepo: repo,
    getBoard: () => null,
    typeName: (typeID) => `type ${typeID}`,
    ledger: createMemberLedger({ repo, table: PLANNING_TABLE }),
    ...extra,
  };
  return buildCorpWork(args);
}

const modules = () => ({
  "services/market/marketTopology": { getJumpCount: () => 2 },
  "services/_shared/referenceData": fakes.fakeReferenceData(),
});

test("R56 (fixR13 F2) wiring: buildCorpWork hands heldByOp to the center hauls - the op's Hauler is passed over; mirror: no dep, the first takes it", async () => {
  await withGameModules(modules(), () => {
    const asked = [];
    const flown = [];
    const heldWork = workWith({
      heldByOp: (memberID) => { asked.push(memberID); return memberID === HELD; },
      flightTrip: (request) => { flown.push(request.characterID); return null; },
    });
    const made = heldWork.devHaul(CORP, OFFICE1, OFFICE2, VELDSPAR, 1000);
    assert.equal(made.success, true, made.errorMsg);
    heldWork.centerHauls.tick(CORP);
    assert.ok(asked.includes(HELD), "the planner asked the wired heldByOp");
    const view = heldWork.centerHauls.list ? heldWork.centerHauls.list(CORP) : null;
    assert.ok(!flown.includes(HELD), "no haul flight for the op's Hauler");
    const holder = heldWork.ledger.holder(CORP, FREE);
    assert.ok(holder && holder.kind === "haul", `the free Hauler took the haul (ledger ${JSON.stringify(holder)} view ${JSON.stringify(view)})`);
    assert.equal(heldWork.ledger.holder(CORP, HELD), null, "the op's Hauler holds no haul");
  });
  await withGameModules(modules(), () => {
    const free = workWith({ heldByOp: () => false });
    const made = free.devHaul(CORP, OFFICE1, OFFICE2, VELDSPAR, 1000);
    assert.equal(made.success, true, made.errorMsg);
    free.centerHauls.tick(CORP);
    const holder = free.ledger.holder(CORP, HELD);
    assert.ok(holder && holder.kind === "haul", "mirror: nobody held, the first Hauler takes it");
  });
});
