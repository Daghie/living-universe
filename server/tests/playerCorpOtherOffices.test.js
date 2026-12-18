"use strict";

require("./helpers/testEnv")();

// Operation centers step 8c: plans.stock.otherOffices (playerCorporations/jobs/plannerDeliveries
// otherOffices, planningRuntime) over a fake stock read and haul engine.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createPlannerDeliveries, MAX_OFFICES } = require("../src/_secondary/playerCorporations/jobs/plannerDeliveries");

const CORP = 98000001;
const HQ = 60000001;
const NAMES = { 60000002: "Zed VII", 60000003: "Abe II", 60000004: "Mid III" };

function build({ offices, open = [], decommissioned = [], centerKeys = {} } = {}) {
  const reads = [];
  const corpStock = {
    readAll: (corpID) => {
      reads.push(corpID);
      return { hq: {}, offices };
    },
  };
  const centerHauls = {
    open: () => open,
    fullLoad: () => ({ haulers: 1, lines: [], full: false }),
    // 0.5 m3 a unit for ore, 2 m3 for the rest.
    m3Of: (kind, lines) => lines.reduce((sum, line) => sum + line.quantity * (kind === "ore" ? 0.5 : 2), 0),
  };
  const centers = {
    of: () => ({
      centers: [
        { key: "hq", isHQ: true, stationID: HQ, decommissioned: false },
        ...Object.entries(centerKeys).map(([stationID, key]) => ({ key, isHQ: false, stationID: Number(stationID), stationName: NAMES[stationID], systemName: "Cen", security: 0.9, decommissioned: decommissioned.includes(Number(stationID)) })),
      ],
    }),
    placeOf: (stationID) => ({ stationName: NAMES[stationID] || `station ${stationID}`, systemName: "Sys", security: 0.4 }),
  };
  const deliveries = createPlannerDeliveries({ corpStock, centerHauls, centers, log: null });
  return { deliveries, reads };
}

const stackOf = (itemID, kind, quantity, inTransit = false) => ({ itemID, typeID: 1, quantity, flagID: 115, kind, claimed: inTransit ? quantity : 0, inTransit });
const officeOf = (officeID, stationID, stacks, isHQ = false) => ({ officeID, stationID, isHQ, items: {}, stacks });

test("otherOffices is built from the read sync made, with no read of its own", () => {
  const w = build({
    offices: [officeOf(1, HQ, [stackOf(1, "ore", 10)], true), officeOf(2, 60000002, [stackOf(2, "ore", 100), stackOf(3, "ore", 20, true), stackOf(4, "items", 3)])],
    centerKeys: { 60000002: "60000002" },
    open: [
      { stage: "waiting", fromOfficeID: 2, toOfficeID: 1 },
      { stage: "outbound", fromOfficeID: 1, toOfficeID: 2 },
      { stage: "inbound", fromOfficeID: 2, toOfficeID: 1 },
      { stage: "waiting", fromOfficeID: 8, toOfficeID: 9 },
    ],
  });
  assert.equal(w.deliveries.otherOffices(CORP), null, "no read yet: nothing to build from");
  w.deliveries.sync(CORP);
  assert.equal(w.reads.length, 1);
  const list = w.deliveries.otherOffices(CORP);
  assert.equal(w.reads.length, 1, "otherOffices adds no read");
  assert.equal(list.length, 1, "the HQ is left out");
  assert.deepEqual(list[0], {
    stationID: 60000002, stationName: "Zed VII", systemName: "Cen", security: 0.9, centerKey: "60000002", decommissioned: false,
    kinds: [
      { kind: "ore", stacks: 2, quantity: 120, volume: 60, inTransit: 1 },
      { kind: "items", stacks: 1, quantity: 3, volume: 6, inTransit: 0 },
    ],
    waitingDeliveries: 1,
    activeDeliveries: 2,
  });
  assert.equal(w.deliveries.otherOffices(CORP), null, "one build per read");
});

test("otherOffices: sorted by station name, empty offices and non-centers handled, decommissioned flagged", () => {
  const w = build({
    offices: [
      officeOf(1, HQ, [], true),
      officeOf(2, 60000002, [stackOf(1, "ore", 1)]),
      officeOf(3, 60000003, [stackOf(2, "ships", 1)]),
      officeOf(4, 60000004, []),
    ],
    centerKeys: { 60000002: "60000002" },
    decommissioned: [60000002],
  });
  w.deliveries.sync(CORP);
  const list = w.deliveries.otherOffices(CORP);
  assert.deepEqual(list.map((entry) => entry.stationName), ["Abe II", "Zed VII"], "an office with no stacks is not listed");
  assert.deepEqual(list.map((entry) => [entry.centerKey, entry.decommissioned]), [[null, false], ["60000002", true]]);
});

test("otherOffices: at most 20 offices", () => {
  const offices = [officeOf(1, HQ, [], true)];
  for (let index = 0; index < 25; index += 1) offices.push(officeOf(100 + index, 61000000 + index, [stackOf(index + 1, "ore", 1)]));
  const w = build({ offices });
  w.deliveries.sync(CORP);
  const list = w.deliveries.otherOffices(CORP);
  assert.equal(MAX_OFFICES, 20);
  assert.equal(list.length, 20);
});

test("otherOffices: a stack a delivery claimed after the read (made by sync) counts as on the way", () => {
  const w = build({
    offices: [officeOf(1, HQ, [], true), officeOf(2, 60000002, [stackOf(5, "items", 3), stackOf(6, "items", 4)])],
    open: [{ stage: "waiting", fromOfficeID: 2, toOfficeID: 1, lines: [{ itemID: 5, typeID: 1, quantity: 3 }] }],
  });
  w.deliveries.sync(CORP);
  const [office] = w.deliveries.otherOffices(CORP);
  assert.deepEqual(office.kinds.map((kind) => [kind.kind, kind.inTransit]), [["items", 1]]);
  assert.equal(office.waitingDeliveries, 1);
});
