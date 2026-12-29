"use strict";
// The stock step of a server start while a pilot is away for a ship at another station of its faction. The start hands
// a ship to every pilot without one; a trip's ship is already set aside under the pilot's next token, so a second draw
// at home was refused as FACTION_TOKEN_COLLISION and the whole start failed.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const options = { skip: !world.available && world.reason };

// The stock saves so far are written: the next one never waits behind them for a busy disk.
const saved = () => require("../src/gameStore").waitForTableFlush("livingCorporationStock");

// The pilot's ship is destroyed and booked so; it waits for the next one.
function loseShip(ledger, pilot, sinceMs) {
  assert.equal(ledger.deployments.lose({ corporationID: pilot.corporationID, token: pilot.stockReservationID, actorID: pilot.actorID,
    operationID: `test:loss:${pilot.actorID}`, flightID: pilot.flightID, nowMs: sinceMs }).success, true);
  Object.assign(pilot, { losses: 1, stockDrawn: false, stockReservationID: null, stockGeneration: 1,
    awaitingStockShipTypeID: pilot.shipTypeID, awaitingStockSinceMs: sinceMs });
}
const credit = (ledger, pilot, token, items) => assert.equal(ledger.deployments.credit({ corporationID: pilot.corporationID,
  stationID: pilot.homeStationID, token, items, actorID: "", nowMs: 1, authority: "test" }).success, true);

// A docked pilot that lost its ship and is away for another one after the wait. `homeShip`: its home shelf has one again by the start.
async function away({ homeShip }) {
  const { WAIT, drive } = require("./helpers/shipFetchTravel");
  const { scene, choose, totals, T } = require("./helpers/shipFetchWorld");
  const s = scene();
  await saved();
  const chosen = choose(s, false);
  assert.ok(chosen, "a pilot whose ship lies at another reachable station");
  const { pilot, fit } = chosen;
  require("./helpers/deploymentStock").emptyShelf(s.ledger, pilot);
  loseShip(s.ledger, pilot, T);
  s.fetch.wave(s.state, T + WAIT, { force: true });
  assert.equal(pilot.fetch?.phase, "outbound");
  if (homeShip) credit(s.ledger, pilot, "test:home-ship", fit.items);
  await saved();
  const f = { s, pilot, fit, trip: { ...pilot.fetch }, now: T + WAIT };
  f.stock = () => totals(s.pool, pilot.factionID, fit.items);
  f.issue = (token = f.trip.token) => s.ledger.deployments.getIssue(pilot.corporationID, token);
  f.issueOf = actor => s.ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
  // The stock step of the next server: a runtime of its own on the same saved pilots and stock.
  f.start = async (before = () => {}) => {
    await saved();
    const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
      livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] } });
    universe._testing.setRuntimeStateForTest(s.state, f.now += 1000);
    const ledger = universe.machines.getCorporationStockLedger();
    Object.assign(s, { universe, ledger, pool: ledger.factionResources, fetch: universe.machines.getShipFetch() });
    before(ledger);
    const result = universe.machines.ensureCorporationStockGenesis(s.state, f.now);
    await saved();
    return result;
  };
  f.wave = async () => { s.fetch.wave(s.state, f.now += 1000, { force: true }); await saved(); };
  f.drive = async phase => { f.now = drive(s, pilot, phase, f.now); await saved(); };
  // Ships of this pilot the ledger has set aside or handed out: never more than one.
  f.ships = () => s.pool.listCustody().filter(row => row.actorID === pilot.actorID && Number(row.shipTypeID) > 0 &&
    ["reserved", "issued"].includes(row.status));
  return f;
}

for (const homeShip of [true, false]) {
  test(`two starts leave a pilot on its way to a ship alone, home shelf ${homeShip ? "with" : "without"} a ship`, options, async () => {
    const f = await away({ homeShip }), { pilot, trip } = f, stock = f.stock();
    for (let run = 0; run < 2; run++) {
      await f.start();
      assert.deepEqual([pilot.fetch?.token, pilot.fetch?.phase, f.issue().status, Number(f.issue().stationID)],
        [trip.token, "outbound", "reserved", trip.sourceStationID]);
      assert.deepEqual([pilot.stockDrawn, pilot.stockReservationID, pilot.awaitingStockShipTypeID], [false, null, pilot.shipTypeID]);
      assert.deepEqual(f.stock(), stock, "nothing leaves or enters the shelves");
    }
    await f.drive("returning");
    await f.start(); await f.start();
    assert.deepEqual([pilot.fetch?.phase, pilot.stockReservationID, pilot.stockDrawn, f.issue().status],
      ["returning", trip.token, true, "issued"], "the way home with the ship goes on too");
    await f.drive(null);
    await f.start();
    assert.deepEqual([pilot.fetch, pilot.stockReservationID, pilot.stockDrawn, f.issue().status], [undefined, trip.token, true, "issued"]);
    assert.deepEqual(f.ships().map(row => row.token), [trip.token], "one ship, not two");
    assert.deepEqual(f.stock(), stock, "and the home shelf keeps its own");
  });
}

test("a ship left set aside elsewhere does not stop a start, goes back, and the pilot gets one at home", options, async () => {
  const f = await away({ homeShip: true }), { pilot, trip, fit } = f, stock = f.stock();
  delete pilot.fetch; // a stop between the saved stock and the saved pilot
  for (let run = 0; run < 2; run++) {
    await f.start();
    assert.deepEqual([f.issue().status, pilot.stockDrawn, pilot.stockReservationID, pilot.awaitingStockShipTypeID],
      ["reserved", false, null, pilot.shipTypeID]);
    assert.deepEqual(f.stock(), stock);
  }
  pilot.awaitingStockSinceMs = f.now; // no new trip in this wave
  await f.wave();
  assert.equal(f.issue().status, "cancelled");
  assert.deepEqual(f.stock(), stock.map((units, i) => units + fit.items[i].quantity), "back on the shelf it was taken from");
  await f.start();
  assert.equal(pilot.stockDrawn, true);
  assert.notEqual(pilot.stockReservationID, trip.token);
  assert.deepEqual([f.issue(pilot.stockReservationID).status, Number(f.issue(pilot.stockReservationID).stationID)],
    ["issued", Number(pilot.homeStationID)]);
  assert.equal(f.ships().length, 1);
  assert.deepEqual(f.stock(), stock, "one ship left the shelves in all");
});

test("a ship set aside at the pilot's own station is handed out by the start", options, async () => {
  const f = await away({ homeShip: true }), { pilot, trip, fit } = f;
  delete pilot.fetch;
  assert.equal(f.s.ledger.deployments.cancel({ corporationID: pilot.corporationID, token: trip.token,
    stationID: trip.sourceStationID, actorID: pilot.actorID, nowMs: f.now }).success, true);
  pilot.stockGeneration = 9;
  const token = `${pilot.actorID}:9:${trip.token.split(":").at(-1)}`, stock = f.stock();
  assert.equal(f.s.ledger.deployments.reserve({ corporationID: pilot.corporationID, stationID: pilot.homeStationID, token,
    actorID: pilot.actorID, shipTypeID: pilot.shipTypeID, items: fit.items, nowMs: f.now }).success, true);
  await f.start();
  assert.deepEqual([pilot.stockDrawn, pilot.stockReservationID, f.issue(token).status], [true, token, "issued"]);
  assert.deepEqual(f.stock(), stock.map((units, i) => units - fit.items[i].quantity), "and only that one");
});

test("a trip to the very station the pilot's stock is booked at still boards its ship itself", options, async () => {
  const f = await away({ homeShip: false }), { pilot, trip } = f, stock = f.stock();
  pilot.stockLocationStationID = trip.sourceStationID;
  await f.start();
  assert.deepEqual([pilot.fetch?.phase, pilot.stockDrawn, pilot.stockReservationID, f.issue().status], ["outbound", false, null, "reserved"]);
  assert.deepEqual(f.stock(), stock);
});

test("a departure whose stock save failed gives its ship back with the next wave, without a restart", options, async t => {
  const f = await away({ homeShip: false }), { pilot, trip, fit, s } = f;
  // Its trip is called off; it leaves again (not in the first wave of this server) with a disk that refuses the save.
  assert.equal(s.ledger.deployments.cancel({ corporationID: pilot.corporationID, token: trip.token,
    stationID: trip.sourceStationID, actorID: pilot.actorID, nowMs: f.now }).success, true);
  delete pilot.fetch;
  await saved();
  const store = require("../src/gameStore"), handoff = require("../src/gameStore/durableHandoff"), before = f.stock();
  const refuse = (owner, name) => { const real = owner[name]; return t.mock.method(owner, name, function (...args) {
    return args.includes("livingCorporationStock") ? { success: false, errorMsg: "TEST_DISK" } : real.apply(this, args); }); };
  const mocks = [refuse(handoff, "handoffOrSync"), refuse(store, "flushTableSync")];
  assert.throws(() => s.fetch.wave(s.state, f.now += 1000, { force: true }), /TEST_DISK/);
  assert.throws(() => s.fetch.wave(s.state, f.now += 1000, { force: true }), /TEST_DISK/, "still refused: nothing is forgotten");
  for (const mock of mocks) mock.mock.restore();
  assert.equal(pilot.fetch, undefined);
  const left = f.ships();
  assert.deepEqual(left.map(row => row.status), ["reserved"], "set aside, without a trip");
  assert.deepEqual(f.stock(), before.map((units, i) => units - fit.items[i].quantity));
  credit(s.ledger, pilot, "test:home-again", fit.items);
  pilot.awaitingStockSinceMs = f.now; // no new trip
  await f.wave();
  assert.equal(f.issue(left[0].token).status, "cancelled");
  assert.deepEqual(f.stock(), before.map((units, i) => units + fit.items[i].quantity), "back, and the one delivered at home");
  assert.equal(s.universe.machines.retryGroundedStockDraw(pilot, f.now += 1000), true);
  assert.deepEqual(f.ships().map(row => [row.status, Number(row.stationID)]), [["issued", Number(pilot.homeStationID)]]);
  assert.deepEqual(f.stock(), before, "one ship");
});

test("a ship set aside at home with an older item list goes back, and the pilot gets one with today's list", options, async () => {
  const f = await away({ homeShip: true }), { pilot, trip, fit, s } = f;
  delete pilot.fetch;
  assert.equal(s.ledger.deployments.cancel({ corporationID: pilot.corporationID, token: trip.token,
    stationID: trip.sourceStationID, actorID: pilot.actorID, nowMs: f.now }).success, true);
  pilot.stockGeneration = 9;
  const token = `${pilot.actorID}:9:${trip.token.split(":").at(-1)}`;
  const older = fit.items.map(item => item.typeID === pilot.shipTypeID ? item : { ...item, quantity: item.quantity + 1 });
  credit(s.ledger, pilot, "test:older", older);
  const stock = f.stock();
  assert.equal(s.ledger.deployments.reserve({ corporationID: pilot.corporationID, stationID: pilot.homeStationID, token,
    actorID: pilot.actorID, shipTypeID: pilot.shipTypeID, items: older, nowMs: f.now }).success, true);
  for (let run = 0; run < 2; run++) {
    await f.start();
    assert.deepEqual([pilot.stockDrawn, pilot.stockReservationID, pilot.awaitingStockShipTypeID, f.issue(token).status],
      [false, null, pilot.shipTypeID, "reserved"]);
  }
  pilot.awaitingStockSinceMs = f.now;
  await f.wave();
  assert.equal(f.issue(token).status, "cancelled");
  assert.deepEqual(f.stock(), stock, "all of the older list is back");
  await f.start();
  const [ship, ...more] = f.ships();
  assert.deepEqual([pilot.stockDrawn, ship.token, ship.status, more.length], [true, pilot.stockReservationID, "issued", 0]);
  assert.deepEqual(ship.items.map(item => [item.typeID, item.quantity]), fit.items.map(item => [item.typeID, item.quantity]));
  assert.deepEqual(f.stock(), stock.map((units, i) => units - fit.items[i].quantity));
});

test("a ship handed out elsewhere without a saved trip goes back, and the start gives the pilot one at home", options, async () => {
  const f = await away({ homeShip: true }), { pilot, trip, s } = f, stock = f.stock();
  assert.equal(s.ledger.deployments.issue({ corporationID: pilot.corporationID, token: trip.token, stationID: trip.sourceStationID,
    actorID: pilot.actorID, nowMs: f.now }).success, true);
  delete pilot.fetch;
  await f.start();
  assert.equal(f.issue().status, "returned");
  assert.deepEqual(f.ships().map(row => [row.token, row.status, Number(row.stationID)]),
    [[pilot.stockReservationID, "issued", Number(pilot.homeStationID)]]);
  assert.deepEqual(f.stock(), stock, "one ship back, one ship out");
});

test("a record the start cannot continue keeps one pilot waiting with its own fit, and no other pilot", options, async () => {
  const f = await away({ homeShip: false }), { s } = f, { degrade } = require("../src/space/npc/ambientTraffic/livingTacklerStock");
  const crew = Object.values(s.state.actors);
  let lower;
  const pilot = crew.find(actor => actor !== f.pilot && actor.stockDrawn === true && actor.role !== "hauler" &&
    degrade(lower = { ...structuredClone(actor), stockDrawn: false }));
  assert.ok(pilot, "a pilot with a lower ship to fall back to");
  const other = crew.slice(crew.indexOf(pilot) + 1).find(actor => actor.stockDrawn === true && actor.homeStationID !== pilot.homeStationID);
  assert.ok(other, "a pilot the start reaches later");
  const otherFit = f.issueOf(other).items;
  // Its own ship is not in stock, and the record of the lower one has an item list no draw would use.
  const list = require("../src/space/npc/ambientTraffic/livingDeploymentFits")
    .createDeploymentFitResolver(require("../src/space/npc/npcData"))(lower).items
    .map(item => item.typeID === lower.shipTypeID ? item : { ...item, quantity: item.quantity + 1 });
  loseShip(s.ledger, pilot, f.now); loseShip(s.ledger, other, f.now);
  credit(s.ledger, pilot, "test:lower", list);
  assert.equal(s.ledger.deployments.reserve({ corporationID: pilot.corporationID, stationID: pilot.homeStationID,
    token: `${pilot.actorID}:1:${lower.doctrineID}`, actorID: pilot.actorID, shipTypeID: lower.shipTypeID, items: list, nowMs: f.now }).success, true);
  require("./helpers/deploymentStock").emptyShelf(s.ledger, pilot);
  credit(s.ledger, other, "test:other", otherFit);
  const own = [pilot.doctrineID, pilot.profileID, pilot.shipTypeID];
  await f.start();
  assert.deepEqual([pilot.doctrineID, pilot.profileID, pilot.shipTypeID], own);
  assert.deepEqual([pilot.stockDrawn, pilot.stockReservationID, pilot.awaitingStockShipTypeID], [false, null, pilot.shipTypeID]);
  assert.deepEqual([other.stockDrawn, f.issueOf(other)?.status], [true, "issued"], "the other pilot has its ship");
  // Anything but a pilot's own record still fails the step: a broken ledger is never started over.
  await assert.rejects(f.start(ledger => { ledger.deployments.reserve = () => { throw new Error("TEST_LEDGER"); }; }), /TEST_LEDGER/);
});
