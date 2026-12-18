"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStateStore } = require("../src/services/industrialHirelings/industrialHirelingState");
const { createCargoCustodyService } = require("../src/services/industrialHirelings/industrialHirelingCargoCustody");

const NOW = 1700000000000;
const copy = value => value === undefined ? undefined : structuredClone(value);

// The real custody and state factories share durable rows across restarts.
// Fail before a write or crash after it, including the archive's two writes.
function fixture() {
  const root = { contracts: {}, manifests: {}, manifestArchive: {} };
  let fault = null;
  const writes = [];
  function mutate(label, action) {
    writes.push(label);
    const hit = fault && fault.label === label;
    if (hit && fault.mode === "before") {
      fault = null;
      return { success: false, errorMsg: "INJECTED_WRITE_FAILURE" };
    }
    action();
    if (hit) { fault = null; throw new Error("INJECTED_CRASH_AFTER_WRITE"); }
    return { success: true };
  }
  const repo = {
    read: (_table, path) => ({ success: true,
      data: copy(path.split("/").filter(Boolean).reduce((v, key) => v && v[key], root)) }),
    write: (_table, path, value) => mutate(`write:${path}:${value.settlementVersion || value.status || ""}`, () => {
      const keys = path.split("/").filter(Boolean);
      let row = root;
      for (const key of keys.slice(0, -1)) row = row[key] ||= {};
      row[keys.at(-1)] = copy(value);
    }),
    remove: (_table, path) => mutate(`remove:${path}`, () => {
      const keys = path.split("/").filter(Boolean);
      const row = keys.slice(0, -1).reduce((v, key) => v[key], root);
      delete row[keys.at(-1)];
    }),
  };
  const manifest = {
    manifestID: "haul-1", contractID: "crew-1", ownerCharacterID: 999,
    schemaVersion: 2, status: "in_transit", sourceContainerID: 10,
    escrowLocationID: 20, destinationStationID: 30, sourceSystemID: 40,
    itemIDs: [100, 101], totalVolumeM3: 25, readyAtMs: NOW - 1, revision: 1,
  };
  root.manifests[manifest.manifestID] = copy(manifest);
  root.contracts[manifest.contractID] = {
    contractID: manifest.contractID, ownerCharacterID: 999, role: "hauler",
    activeManifestID: manifest.manifestID, cargoStatus: "in_transit",
    order: "haul_operation", runtimeFleetID: 55, runtimeEntityIDs: [1000],
    runtimeShipItemID: 1000, statistics: { tripsCompleted: 0, cargoHauledM3: 0 },
  };
  const items = new Map([100, 101].map(itemID => [itemID,
    { itemID, ownerID: 999, locationID: 20, quantity: 1, typeID: 1 }]));
  const moves = [];
  const itemStore = {
    ITEM_FLAGS: { HANGAR: 4 }, findItemById: id => copy(items.get(id)),
    moveItemToLocation: (id, locationID) => mutate(`move:${id}:${locationID}`, () => {
      items.get(id).locationID = locationID; moves.push([id, locationID]);
    }),
    setInventoryItemTransient: id => mutate(`persist:${id}`, () => {}),
  };
  const restart = () => createCargoCustodyService({
    config: { livingUniverseEnabled: true, industrialHirelingsEnabled: true,
      industrialHirelingsHaulingEnabled: true },
    stateStore: createStateStore({ repo }), itemStore,
  });
  return { root, items, moves, writes, restart, manifest,
    state: createStateStore({ repo }),
    fail: (label, mode) => { fault = { label, mode }; },
  };
}

function assertSettled(f, expectedMoves = 2) {
  const contract = f.state.getContract("crew-1");
  assert.equal(contract.statistics.tripsCompleted, 1);
  assert.equal(contract.statistics.cargoHauledM3, 25);
  assert.equal(contract.activeManifestID, null);
  assert.equal(contract.order, "standby");
  assert.equal(contract.runtimeFleetID, 0);
  assert.deepEqual(contract.runtimeEntityIDs, []);
  assert.equal(contract.runtimeShipItemID, 0);
  assert.equal(f.moves.length, expectedMoves);
  assert.ok([...f.items.values()].every(item => item.locationID === 30));
  assert.equal(f.state.listManifests().length, 0);
  assert.equal(f.state.getManifest("haul-1").settlementVersion, 1);
}

for (const mode of ["before", "after"]) {
  for (const write of ["move:100:30", "move:101:30", "write:/manifests/haul-1:delivered",
    "write:/contracts/crew-1:", "write:/manifests/haul-1:1",
    "write:/manifestArchive/haul-1:1", "remove:/manifests/haul-1"]) {
    test(`delivery retries exactly once after ${mode} ${write}`, () => {
      const f = fixture();
      f.fail(write, mode);
      if (mode === "before") assert.equal(f.restart().deliverManifest("haul-1", NOW).success, false);
      else assert.throws(() => f.restart().deliverManifest("haul-1", NOW), /INJECTED_CRASH/);
      assert.equal(f.restart().reconcileDueManifests(NOW + 60001).success, true);
      assert.equal(f.restart().deliverManifest("haul-1", NOW + 60002).success, true);
      assertSettled(f);
      // Once archived, even a later order and an old replay cannot reset the crew.
      f.root.contracts["crew-1"].order = "follow_owner";
      f.restart().deliverManifest("haul-1", NOW + 70000);
      assert.equal(f.root.contracts["crew-1"].order, "follow_owner");
      assert.equal(f.root.contracts["crew-1"].statistics.tripsCompleted, 1);
    });
  }
}

test("scheduler discovers an old archived delivery whose contract never settled", () => {
  const f = fixture();
  const old = { ...f.manifest, schemaVersion: 1, status: "delivered",
    deliveredAtMs: NOW, archivedAtMs: NOW, archiveReason: "delivered" };
  delete f.root.manifests[old.manifestID];
  f.root.manifestArchive[old.manifestID] = old;
  for (const item of f.items.values()) item.locationID = 30;
  const result = f.restart().reconcileDueManifests(NOW + 1);
  assert.equal(result.data.delivered, 1);
  assertSettled(f, 0);
});

test("old completed deliveries gain a marker without adding a trip", () => {
  const f = fixture();
  Object.assign(f.root.manifests["haul-1"], { schemaVersion: 1, status: "delivered", deliveredAtMs: NOW });
  Object.assign(f.root.contracts["crew-1"], { activeManifestID: null,
    lastDeliveryAtMs: NOW, lastDeliveryStationID: 30,
    statistics: { tripsCompleted: 1, cargoHauledM3: 25 } });
  assert.equal(f.restart().deliverManifest("haul-1", NOW + 1).success, true);
  assert.equal(f.state.getContract("crew-1").statistics.tripsCompleted, 1);
  assert.equal(f.moves.length, 0);
});

test("legacy recovery stays discoverable when the receipt is saved but the manifest write fails", () => {
  const f = fixture();
  f.root.manifestArchive["haul-1"] = { ...f.manifest, schemaVersion: 1,
    status: "delivered", deliveredAtMs: NOW, archivedAtMs: NOW };
  delete f.root.manifests["haul-1"];
  for (const item of f.items.values()) item.locationID = 30;
  f.fail("write:/manifests/haul-1:1", "before");
  assert.equal(f.restart().reconcileDueManifests(NOW + 1).success, false);
  assert.equal(f.state.getContract("crew-1").statistics.tripsCompleted, 1);
  // Expiry can archive a released contract before the next cargo pass.
  f.root.archive = { "crew-1": { ...f.root.contracts["crew-1"], archivedAtMs: NOW + 2 } };
  delete f.root.contracts["crew-1"];
  assert.equal(f.restart().reconcileDueManifests(NOW + 3).success, true);
  assert.equal(f.state.listManifests().length, 0);
  assert.equal(f.root.archive["crew-1"].statistics.tripsCompleted, 1);
  assert.equal(f.moves.length, 0);
});

for (const mode of ["before", "after"]) {
  for (const write of ["write:/manifests/haul-1:cancelled", "write:/contracts/crew-1:",
    "write:/manifests/haul-1:1", "write:/manifestArchive/haul-1:1", "remove:/manifests/haul-1"]) {
    test(`cancellation recovers after ${mode} ${write}`, () => {
      const f = fixture();
      f.root.manifests["haul-1"].status = "reserved";
      for (const item of f.items.values()) item.locationID = 10;
      f.fail(write, mode);
      if (mode === "before") assert.equal(f.restart().cancelReservation("haul-1", NOW).success, false);
      else assert.throws(() => f.restart().cancelReservation("haul-1", NOW), /INJECTED_CRASH/);
      assert.equal(f.restart().cancelReservation("haul-1", NOW + 1).success, true);
      assert.equal(f.state.getContract("crew-1").activeManifestID, null);
      assert.equal(f.state.getContract("crew-1").statistics.tripsCompleted, 0);
      assert.equal(f.moves.length, 0);
      assert.equal(f.state.listManifests().length, 0);
    });
  }
}

test("pickup retries a failed contract update after the transit manifest was saved", () => {
  const f = fixture();
  // This is the durable state after saving in_transit but losing its contract write.
  f.root.contracts["crew-1"].cargoStatus = "collecting";
  f.fail("write:/contracts/crew-1:", "before");
  assert.equal(f.restart().collectReservedManifest("haul-1", NOW).success, false);
  assert.equal(f.restart().collectReservedManifest("haul-1", NOW + 1).success, true);
  assert.equal(f.state.getContract("crew-1").cargoStatus, "in_transit");
  assert.equal(f.moves.length, 0);
});

test("ambiguous legacy accounting returns an error and leaves goods and totals alone", () => {
  const f = fixture();
  Object.assign(f.root.manifests["haul-1"], { schemaVersion: 1, status: "delivered", deliveredAtMs: NOW });
  f.root.contracts["crew-1"].activeManifestID = null;
  const result = f.restart().reconcileDueManifests(NOW + 1);
  assert.equal(result.success, false);
  assert.match(result.data.errors[0].errorMsg, /LEGACY_SETTLEMENT_AMBIGUOUS/);
  assert.equal(f.state.getContract("crew-1").statistics.tripsCompleted, 0);
  assert.equal(f.moves.length, 0);
  assert.equal(f.state.listManifests().length, 1);
});

test("a cancelled reservation retries contract settlement and never delivers its goods", () => {
  const f = fixture();
  f.root.manifests["haul-1"].status = "reserved";
  for (const item of f.items.values()) item.locationID = 10;
  f.fail("write:/contracts/crew-1:", "before");
  assert.equal(f.restart().cancelReservation("haul-1", NOW).success, false);
  assert.equal(f.restart().reconcileDueManifests(NOW + 1).success, true);
  assert.equal(f.state.getContract("crew-1").activeManifestID, null);
  assert.equal(f.state.getContract("crew-1").statistics.tripsCompleted, 0);
  assert.equal(f.moves.length, 0);
  assert.equal(f.state.listManifests().length, 0);
});

test("a different active haul blocks settlement without changing that contract", () => {
  const f = fixture();
  f.root.contracts["crew-1"].activeManifestID = "haul-2";
  const result = f.restart().deliverManifest("haul-1", NOW);
  assert.equal(result.success, false);
  assert.equal(f.state.getContract("crew-1").activeManifestID, "haul-2");
  assert.equal(f.state.getContract("crew-1").statistics.tripsCompleted, 0);
});
