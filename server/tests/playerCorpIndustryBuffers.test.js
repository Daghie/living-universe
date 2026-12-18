"use strict";

require("./helpers/testEnv")();

// Operation centers step 11a: a manufacturing hub keeps stock on site
// (playerCorporations/jobs/plannerDeliveries): buffer refills from the offices' spare, urgent
// deliveries for a short batch, and the hub's stock never pulled back to the HQ.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpStock } = require("../src/_secondary/playerCorporations/planner/corpStock");
const { createCenterHauls, kindOf } = require("../src/_secondary/playerCorporations/jobs/centerHauls");
const { createPlannerDeliveries, STACK_WAIT_MS } = require("../src/_secondary/playerCorporations/jobs/plannerDeliveries");
const { createHoldProfile } = require("../src/_secondary/playerCorporations/ships/holdProfile");

const CORP = 98000001;
const HQ_STATION = 60000001;
const HUB_STATION = 60000002;
const HQ_OFFICE = 500;
const HUB_OFFICE = 600;
const SYSTEM = { [HQ_STATION]: 10, [HUB_STATION]: 11 };
const TRITANIUM = 34; // minerals, 0.01 m3
const PYERITE = 35;
const SALVAGE = 25590; // salvage, 0.01 m3
const OTHER_SALVAGE = 25591;
const VELDSPAR = 1230; // ore, 0.1 m3
const INDUSTRY = 115;
const START = 1_700_000_000_000;
const TYPES = {
  [TRITANIUM]: { volume: 0.01, groupID: 18, categoryID: 4, name: "Tritanium" },
  [PYERITE]: { volume: 0.01, groupID: 18, categoryID: 4, name: "Pyerite" },
  [SALVAGE]: { volume: 0.01, groupID: 754, categoryID: 4, name: "Armor Plates" },
  [OTHER_SALVAGE]: { volume: 0.01, groupID: 754, categoryID: 4, name: "Tripwire" },
  [VELDSPAR]: { volume: 0.1, groupID: 462, categoryID: 25, name: "Veldspar" },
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

const HAULER = {
  memberID: 2, name: "Hauler", career: "industrialist", sub: "hauler", docked: true, homeStationID: HQ_STATION, activeHullID: null, skills: {},
  hulls: [{ hullID: "h-small", typeID: 1002, itemID: 9001 }],
};

const stack = (itemID, typeID, quantity, extra = {}) => ({ itemID, typeID, quantity, flagID: INDUSTRY, singleton: 0, categoryID: 4, ...extra });

// use: { [stationID]: [{ typeID, quantity }] }, the seven-day use per station.
function world({ contents = {}, use = {}, manufacturing = [HQ_STATION, HUB_STATION], members = [HAULER], withHubs = true } = {}) {
  const clock = { t: START };
  const repo = memRepo();
  const offices = [
    { stationID: HQ_STATION, officeID: HQ_OFFICE, officeFolderID: 501, itemID: 502 },
    { stationID: HUB_STATION, officeID: HUB_OFFICE, officeFolderID: 601, itemID: 602 },
  ];
  const place = { [HQ_OFFICE]: [], [HUB_OFFICE]: [], ...contents };
  const everything = () => Object.values(place).flat();
  const hauls = createCenterHauls({
    readMembers: () => members.map((member) => ({ ...member })),
    reservations: { heldBy: () => null },
    holdProfile: createHoldProfile({
      buildShipResourceState: () => ({ cargoCapacity: 100, attributes: {} }),
      holdDefinitions: [],
      requiredSkillsOf: () => [],
      typeOf: () => ({ capacity: 100 }),
      log: { warn() {}, info() {} },
    }),
    listOfficeItem: (itemID) => {
      const item = everything().find((entry) => entry.itemID === itemID);
      return item ? { ownerID: CORP, singleton: 0, ...item } : null;
    },
    transferItem: () => ({ success: true }),
    officeByID: (corpID, officeID) => {
      const office = offices.find((entry) => entry.officeID === officeID);
      return office ? { officeID, stationID: office.stationID, solarSystemID: SYSTEM[office.stationID] } : null;
    },
    divisionFlag: () => INDUSTRY,
    typeOf: (typeID) => TYPES[typeID] || { volume: 1 },
    jumps: (from, to) => Math.abs(from - to),
    systemOf: (stationID) => SYSTEM[stationID] || 0,
    hullsAt: (member) => member.hulls,
    stationName: (id) => `station ${id}`,
    repo,
    table: "t",
    now: () => clock.t,
    log: { warn() {} },
  });
  const corpStock = createCorpStock({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ_STATION, ceoID: 1 }),
    getCorporationOffices: () => offices,
    listContainerItems: (ownerID, locationID) => place[locationID] || [],
    getBlueprintState: () => null,
    kindOf: (item) => kindOf({ ...(TYPES[item.typeID] || {}), singleton: item.singleton }),
    openDeliveries: (corpID) => hauls.open(corpID),
    log: { warn() {} },
  });
  const hubRow = (stationID) => ({ stationID, officeID: stationID === HQ_STATION ? HQ_OFFICE : HUB_OFFICE, isHQ: stationID === HQ_STATION });
  const deliveries = createPlannerDeliveries({
    corpStock,
    centerHauls: hauls,
    hubsOf: withHubs ? (corpID, role) => (role === "manufacturing" ? manufacturing.map(hubRow) : [hubRow(HQ_STATION)]) : null,
    industryFlag: () => INDUSTRY,
    industryByStation: () => use,
    repo,
    table: "t",
    now: () => clock.t,
    log: { warn() {} },
  });
  return { clock, repo, place, hauls, corpStock, deliveries };
}

const open = (w) => w.hauls.open(CORP).sort((a, b) => a.deliveryID.localeCompare(b.deliveryID));
const quantityIn = (delivery) => delivery.lines.reduce((sum, line) => sum + line.quantity, 0);
const waiting = (typeID, short, extra = {}) => ({
  key: "g/1#0", name: "Plate", status: "waiting", stationID: HUB_STATION, inputs: [{ typeID, quantity: short }], waitingFor: [{ typeID, short }], ...extra,
});

test("buffer: a hub below its seven-day use gets a full Hauler load from the HQ's spare, into its Industry division", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 30000)], [HUB_OFFICE]: [stack(2, TRITANIUM, 1000)] },
    use: { [HUB_STATION]: [{ typeID: TRITANIUM, quantity: 20000 }] },
  });
  w.deliveries.sync(CORP, { jobs: [] });
  const [delivery] = open(w);
  assert.equal(open(w).length, 1);
  assert.equal(delivery.priority, "normal");
  assert.equal(delivery.kind, "minerals");
  assert.equal(delivery.fromOfficeID, HQ_OFFICE);
  assert.equal(delivery.toOfficeID, HUB_OFFICE);
  assert.equal(delivery.division, "industry");
  assert.match(delivery.reason, /^buffer/);
  assert.equal(quantityIn(delivery), 10000, "100 m3 of cargo is a full load of the 19000 short");
});

test("buffer: not twice while one is open, and nothing when the offices hold no spare above their own use", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 30000)], [HUB_OFFICE]: [] },
    use: { [HUB_STATION]: [{ typeID: TRITANIUM, quantity: 20000 }] },
  });
  for (let pass = 0; pass < 3; pass += 1) w.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(w).length, 1, "one open buffer delivery per hub and kind");
  // The HQ keeps what it uses itself: it holds 20000 and its own use is 20000, so nothing is spare.
  const own = world({
    contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 20000)], [HUB_OFFICE]: [] },
    use: { [HUB_STATION]: [{ typeID: TRITANIUM, quantity: 20000 }], [HQ_STATION]: [{ typeID: TRITANIUM, quantity: 20000 }] },
  });
  own.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(own).length, 0, "no spare");
  // Nothing at any office: nothing to send.
  const none = world({ contents: { [HQ_OFFICE]: [], [HUB_OFFICE]: [] }, use: { [HUB_STATION]: [{ typeID: TRITANIUM, quantity: 20000 }] } });
  none.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(none).length, 0, "nothing anywhere");
});

test("buffer: a shortfall smaller than a load is sent only once it is older than 48 hours", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 30000)], [HUB_OFFICE]: [stack(2, TRITANIUM, 1000)] },
    use: { [HUB_STATION]: [{ typeID: TRITANIUM, quantity: 5000 }] },
  });
  w.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(w).length, 0, "4000 units are 40 m3, no full load yet");
  w.clock.t = START + STACK_WAIT_MS - 1000;
  w.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(w).length, 0);
  w.clock.t = START + STACK_WAIT_MS;
  w.deliveries.sync(CORP, { jobs: [] });
  const [delivery] = open(w);
  assert.equal(open(w).length, 1);
  assert.equal(quantityIn(delivery), 4000, "the whole shortfall");
  assert.equal(delivery.toOfficeID, HUB_OFFICE);
  assert.deepEqual(Object.keys(w.repo.rows[`/bufferSeen/${CORP}`].entries), [`${HUB_OFFICE}:${TRITANIUM}`]);
});

test("buffer: stock a hub keeps is not sent back to the HQ, what it holds above its use goes as any office's would", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [], [HUB_OFFICE]: [stack(2, TRITANIUM, 25000)] },
    use: { [HUB_STATION]: [{ typeID: TRITANIUM, quantity: 20000 }] },
  });
  w.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(w).length, 0, "5000 above the use is under a full load");
  w.place[HUB_OFFICE] = [stack(2, TRITANIUM, 35000)];
  w.deliveries.sync(CORP, { jobs: [] });
  const [delivery] = open(w);
  assert.equal(open(w).length, 1);
  assert.equal(delivery.fromOfficeID, HUB_OFFICE);
  assert.equal(delivery.toOfficeID, HQ_OFFICE);
  assert.equal(quantityIn(delivery), 10000, "a full load of what is above the 20000 kept");
  // Without the hub setting the whole stack would be a normal delivery to the HQ.
  const plain = world({ contents: { [HQ_OFFICE]: [], [HUB_OFFICE]: [stack(2, TRITANIUM, 25000)] }, withHubs: false });
  plain.deliveries.sync(CORP, { jobs: [] });
  assert.equal(quantityIn(open(plain)[0]), 10000);
});

test("batch: a waiting batch short of an input gets an urgent delivery from where it is free, to its own station", () => {
  const w = world({ contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 5000)], [HUB_OFFICE]: [] } });
  w.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 800)] });
  const [delivery] = open(w);
  assert.equal(open(w).length, 1);
  assert.equal(delivery.priority, "urgent");
  assert.equal(delivery.fromOfficeID, HQ_OFFICE);
  assert.equal(delivery.toOfficeID, HUB_OFFICE);
  assert.equal(delivery.division, "industry");
  assert.equal(delivery.reason, "for Plate");
  assert.deepEqual(delivery.lines, [{ itemID: 1, typeID: TRITANIUM, quantity: 800 }]);
  // Next pass: the delivery on the way covers it.
  w.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 800)] });
  assert.equal(open(w).length, 1);
});

test("batch: a delivery on the way to the station covers it (a buffer one too), and so does a batch that is not short", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 30000)], [HUB_OFFICE]: [] },
    use: { [HUB_STATION]: [{ typeID: TRITANIUM, quantity: 20000 }] },
  });
  w.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(w).length, 1, "the buffer delivery of 10000");
  w.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 800)] });
  assert.equal(open(w).length, 1, "no urgent one: the buffer delivery carries it");
  w.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 12000)] });
  const urgent = open(w).filter((delivery) => delivery.priority === "urgent");
  assert.equal(urgent.length, 1, "only what the buffer delivery does not cover is short");
  // The 2000 short, topped up to the hub's use: 20000 kept, 10000 on the way, 2000 arriving.
  assert.equal(quantityIn(urgent[0]), 10000);
  // A ready batch, and one with nothing short, ask for nothing.
  const quiet = world({ contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 5000)], [HUB_OFFICE]: [] } });
  quiet.deliveries.sync(CORP, { jobs: [{ ...waiting(TRITANIUM, 800), status: "ready", waitingFor: [] }, { ...waiting(TRITANIUM, 800), waitingFor: [] }] });
  assert.equal(open(quiet).length, 0);
});

test("batch: nothing is sent when no office has the type to spare, or no Hauler pilot exists, or the corp has no hub", () => {
  const empty = world({ contents: { [HQ_OFFICE]: [stack(1, PYERITE, 100)], [HUB_OFFICE]: [] } });
  empty.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 800)] });
  assert.equal(open(empty).length, 0);
  // The HQ keeps what its own batches need: nothing is spare.
  const keeps = world({ contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 900)], [HUB_OFFICE]: [] } });
  keeps.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 800), waiting(TRITANIUM, 300, { key: "g/2#0", stationID: HQ_STATION, status: "ready", waitingFor: [] })] });
  assert.equal(quantityIn(open(keeps)[0] || { lines: [] }), 600, "900 held, 300 needed at the HQ: 600 spare");
  const noHauler = world({ members: [], contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 5000)], [HUB_OFFICE]: [] } });
  noHauler.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 800)] });
  assert.equal(open(noHauler).length, 0);
  const noHubs = world({ withHubs: false, contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 5000)], [HUB_OFFICE]: [] } });
  noHubs.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 800)] });
  assert.equal(open(noHubs).length, 0, "without hubs the batches' stations mean nothing here");
});

test("begin(): a hub's stock is not offered to the HQ's plan lines (the plans count it already)", () => {
  const w = world({ contents: { [HQ_OFFICE]: [], [HUB_OFFICE]: [stack(2, TRITANIUM, 5000)] } });
  const remote = w.deliveries.begin(CORP);
  assert.equal(remote.has(TRITANIUM), false);
  const plain = world({ withHubs: false, contents: { [HQ_OFFICE]: [], [HUB_OFFICE]: [stack(2, TRITANIUM, 5000)] } });
  assert.equal(plain.deliveries.begin(CORP).has(TRITANIUM), true, "an office that is no hub is still covered from, as before");
});

// ---- urgent batch deliveries: top-up and one open delivery per (from, to, kind) ----

const lineMap = (delivery) => Object.fromEntries(delivery.lines.map((line) => [line.itemID, line.quantity]));

test("top-up: a salvage shortfall of 3 carries the source's spare of that type too, not a type the hub does not use", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [stack(1, SALVAGE, 100), stack(2, SALVAGE, 403), stack(3, OTHER_SALVAGE, 900)], [HUB_OFFICE]: [] },
  });
  w.deliveries.sync(CORP, { jobs: [waiting(SALVAGE, 3)] });
  const [delivery] = open(w);
  assert.equal(open(w).length, 1);
  assert.equal(delivery.priority, "urgent");
  assert.equal(delivery.kind, "salvage");
  assert.deepEqual(lineMap(delivery), { 1: 100, 2: 403 }, "all 503 spare, and none of the other type");
  assert.equal(delivery.lines[0].itemID, 1, "the shortfall's stack leads");
  // The next pass: it is on the way and covers the batch.
  w.deliveries.sync(CORP, { jobs: [waiting(SALVAGE, 3)] });
  assert.equal(open(w).length, 1);
});

test("top-up: the load cap holds and the shortfall is in the load", () => {
  const w = world({ contents: { [HQ_OFFICE]: [stack(1, SALVAGE, 30000)], [HUB_OFFICE]: [] } });
  w.deliveries.sync(CORP, { jobs: [waiting(SALVAGE, 3)] });
  const [delivery] = open(w);
  assert.equal(open(w).length, 1);
  assert.equal(quantityIn(delivery), 10000, "100 m3 of cargo is a load of 0.01 m3 salvage");
  assert.equal(delivery.lines[0].itemID, 1);
  // A shortfall that fills the load alone gets no top-up and is still all there.
  const big = world({ contents: { [HQ_OFFICE]: [stack(1, SALVAGE, 30000)], [HUB_OFFICE]: [] } });
  big.deliveries.sync(CORP, { jobs: [waiting(SALVAGE, 12000)] });
  assert.equal(quantityIn(open(big)[0]), 12000);
});

test("top-up: claimed and kept stock is not taken", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [stack(1, SALVAGE, 100), stack(2, SALVAGE, 200)], [HUB_OFFICE]: [] },
    use: { [HQ_STATION]: [{ typeID: SALVAGE, quantity: 50 }] },
  });
  // Another delivery has claimed 60 of stack 2 (to the HQ, as an office's leftover would be).
  assert.ok(w.hauls.create(CORP, { kind: "salvage", priority: "normal", fromOfficeID: HQ_OFFICE, toOfficeID: HUB_OFFICE, lines: [{ itemID: 2, typeID: SALVAGE, quantity: 60 }], reason: "other" }).success);
  w.deliveries.sync(CORP, { jobs: [waiting(SALVAGE, 100)] });
  const urgent = open(w).filter((delivery) => delivery.priority === "urgent");
  assert.equal(urgent.length, 1);
  // 300 held, 60 claimed, 50 kept by the HQ (taken from the newest stack): 190 spare.
  assert.equal(quantityIn(urgent[0]), 190);
  assert.equal(lineMap(urgent[0])[2], 90, "stack 2: 200, less 60 claimed, less the 50 kept");
});

test("top-up: ore only up to what the hub keeps, so it is not routed back", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [stack(1, VELDSPAR, 5000, { categoryID: 25 })], [HUB_OFFICE]: [stack(2, VELDSPAR, 100, { categoryID: 25 })] },
    use: { [HUB_STATION]: [{ typeID: VELDSPAR, quantity: 600 }] },
  });
  w.deliveries.sync(CORP, { jobs: [waiting(VELDSPAR, 200)] });
  const urgent = open(w).filter((delivery) => delivery.priority === "urgent");
  assert.equal(urgent.length, 1);
  assert.equal(urgent[0].kind, "ore");
  assert.equal(quantityIn(urgent[0]), 500, "600 kept, 100 held, 400 more: the 200 short and 300 on top");
  // No second delivery (the buffer would not ask again).
  w.deliveries.sync(CORP, { jobs: [waiting(VELDSPAR, 200)] });
  assert.equal(open(w).length, 1);
  // A hub with no use of its own (only the batch) is sent the shortfall and no more.
  const bare = world({ contents: { [HQ_OFFICE]: [stack(1, VELDSPAR, 5000, { categoryID: 25 })], [HUB_OFFICE]: [] } });
  bare.deliveries.sync(CORP, { jobs: [waiting(VELDSPAR, 200)] });
  assert.equal(quantityIn(open(bare)[0]), 200);
});

test("one open urgent delivery per (from, to, kind): a new shortfall joins it while it waits", () => {
  const w = world({ contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 5000), stack(2, PYERITE, 100)], [HUB_OFFICE]: [] } });
  w.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 3)] });
  assert.equal(open(w).length, 1);
  const id = open(w)[0].deliveryID;
  w.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 800)] });
  assert.equal(open(w).length, 1, "merged, not a second delivery");
  assert.equal(open(w)[0].deliveryID, id);
  assert.deepEqual(open(w)[0].lines, [{ itemID: 1, typeID: TRITANIUM, quantity: 800 }], "3 on the way plus the 797 still short");
  // A shortfall of another kind is its own delivery.
  w.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 800), waiting(SALVAGE, 5, { key: "g/2#0" })] });
  assert.equal(open(w).length, 1, "no salvage to send: nothing new");
});

test("one open urgent delivery: one already on its way is not extended, a new shortfall makes a new delivery", () => {
  const w = world({ contents: { [HQ_OFFICE]: [stack(1, TRITANIUM, 5000)], [HUB_OFFICE]: [] } });
  w.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 300)] });
  const [first] = open(w);
  w.repo.rows[`/deliveries/${CORP}/${first.deliveryID}`] = { ...first, stage: "inbound", memberID: 2, carried: first.lines, moved: {} };
  w.deliveries.sync(CORP, { jobs: [waiting(TRITANIUM, 900)] });
  assert.equal(open(w).length, 2);
  const flying = w.repo.rows[`/deliveries/${CORP}/${first.deliveryID}`];
  assert.equal(quantityIn(flying), 300, "the flying one is as it was");
  const fresh = open(w).find((delivery) => delivery.deliveryID !== first.deliveryID);
  assert.equal(quantityIn(fresh), 600, "the 900 short, less the 300 on the way");
});
