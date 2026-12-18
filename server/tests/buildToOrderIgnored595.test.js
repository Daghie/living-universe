"use strict";
// #595 (b29): a buy order the build-to-order scan ignores for a static reason gets ONE log line, so a run can see it.
// run8's test bid sat at Jita 4-4 (60003760, Caldari Navy: not a faction factory base) and vanished without a line.
// RED on the code before: no "[BuildToOrder] ignored" line at all.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const buildToOrder = require("../src/_secondary/factionMarkets/buildToOrder");

const FACTION = 500001, CORP = 98190101, BASE = 60001666, JITA = 60003760, BUILT = 16519, OTHER = 34;
const NOW = 1_800_000_000_000, SCAN_MS = 600_000;
const bid = (orderId, stationId, typeId) => ({ escrowType: "buy", orderId, stationId, typeId, remainingQuantity: 2,
  price: 150_000, walletOwnerId: 140000005, ownerId: 140000005 });

function scan(bids, root, nowMs) {
  const lines = [];
  const svc = buildToOrder.createBuildToOrder({ root, nowMs, factionIDs: [FACTION],
    employerOf: id => (Number(id) === CORP ? { factionID: FACTION } : null),
    stationOf: id => (Number(id) === BASE ? { stationID: BASE, corporationID: CORP } : null),
    eligible: (_station, typeID) => typeID === BUILT, listBids: () => bids, log: line => lines.push(line) });
  return { rows: svc.intake(), lines };
}

test("a bid at a station that is not a faction factory base, or for a type not built there, is logged once and skipped", () => {
  buildToOrder._resetForTest();
  const root = {};
  const bids = [bid("9001", JITA, BUILT), bid("9002", BASE, OTHER), bid("9003", BASE, BUILT)];
  const first = scan(bids, root, NOW);
  assert.deepEqual(first.rows.map(row => row.orderID), ["9003"], "only the bid at a base for a built type is a candidate");
  assert.deepEqual(first.lines.filter(line => line.includes("ignored")), [
    "[BuildToOrder] ignored bid=9001 station=60003760 type=16519 reason=station is not a faction factory base",
    "[BuildToOrder] ignored bid=9002 station=60001666 type=34 reason=type is not built at this base",
  ]);
  // the next scan skips them again without repeating the lines
  const second = scan(bids, root, NOW + SCAN_MS);
  assert.equal(second.lines.filter(line => line.includes("ignored")).length, 0);
});

test("the ignored-bid lines stop after the per-process cap with one 'not logged' line", () => {
  buildToOrder._resetForTest();
  const bids = Array.from({ length: 100 }, (_, index) => bid(String(10_000 + index), JITA, BUILT));
  const { lines } = scan(bids, {}, NOW);
  const ignoredLines = lines.filter(line => line.includes("ignored"));
  assert.equal(ignoredLines.length, 65, "64 bid lines + one cap line, not one per bid");
  assert.match(ignoredLines[64], /more than 64 bids skipped; further ones are not logged until restart/);
  assert.equal(scan(bids, {}, NOW + SCAN_MS).lines.filter(line => line.includes("ignored")).length, 0, "nothing on later scans");
});

test("test hook: station 'auto' parses to stationID 0; other non-numbers stay refused", () => {
  const read = value => buildToOrder.readTestBid({ env: { EVEJS_TEST_BUILD_TO_ORDER_BID: value }, exists: () => true, warn: () => {} });
  assert.deepEqual(read("140000005:auto:16519:2:150000"),
    { characterID: 140000005, stationID: 0, typeID: 16519, quantity: 2, price: 150000 });
  assert.deepEqual(read("140000005:AUTO:16519:2:150000")?.stationID, 0);
  assert.equal(read("140000005:jita:16519:2:150000"), null);
  assert.equal(read("auto:60001666:16519:2:150000"), null, "only the station may be auto");
  assert.equal(read("140000005:0:16519:2:150000"), null, "a literal 0 station is still refused");
});

test("test hook: 'auto' resolves to the lowest-ID Caldari non-pirate base with a worker that builds the type", () => {
  const employers = { 98190101: { factionID: 500001 }, 98190102: { factionID: 500001 }, 98190201: { factionID: 500002 },
    1000127: { factionID: 500001, pirate: true } };
  const stations = [
    { stationID: 60000004, corporationID: 98190201 },          // Minmatar: wrong faction
    { stationID: 60000005, corporationID: 1000127 },           // pirate corp
    { stationID: 60000006, corporationID: 98190101 },          // no worker
    { stationID: 60000007, corporationID: 98190102 },          // type not built here
    { stationID: 60001666, corporationID: 98190101 },          // the one
    { stationID: 60009999, corporationID: 98190102 },          // valid but higher ID
    { stationID: 60003760, corporationID: 1000035 },           // Jita 4-4: not a faction base
  ];
  const resolve = spec => buildToOrder.resolveTestBidStation(spec, { stations,
    employerOf: id => employers[id] || null,
    hasWorker: id => id !== 60000006,
    eligible: (station, typeID) => typeID === BUILT && station.stationID !== 60000007 });
  assert.equal(resolve({ stationID: 0, typeID: BUILT }), 60001666);
  assert.equal(resolve({ stationID: 0, typeID: OTHER }), 0, "nothing builds it: 0");
  assert.equal(resolve({ stationID: JITA, typeID: BUILT }), JITA, "an explicit station is kept as given");
});

test("test hook: an 'auto' spec waits for a base, then places ONE buy order at it; gives up after the wait cap", async () => {
  const spec = { characterID: 140000005, stationID: 0, typeID: BUILT, quantity: 2, price: 150000 };
  const sessionFor = s => ({ charid: s.characterID, stationid: s.stationID, regionid: 10000002, sendNotification() {} });
  const buys = [], lines = [];
  const executeBuy = async request => { buys.push(request); return { boughtQuantity: 0, remainingQuantity: 2 }; };
  const root = {};
  let base = 0;
  const place = () => buildToOrder.placeTestBid({ root, executeBuy, sessionFor, spec, resolveStation: () => base,
    log: line => lines.push(line) });
  await place(); await place();
  assert.equal(buys.length, 0, "no base yet: no order, no once-flag");
  assert.equal(root.factionMarkets.buildToOrderTestBidPlaced, undefined);
  assert.equal(lines.filter(line => line.includes("waiting")).length, 1, "one waiting line, not one per pulse");
  base = BASE;
  await place(); await place();
  assert.equal(buys.length, 1, "placed once");
  assert.equal(buys[0].stationID, BASE);
  assert.equal(buys[0].session.stationid, BASE, "the session is docked at the resolved base");
  assert.ok(lines.includes(`[BuildToOrder] TEST ONLY: station=auto -> ${BASE}`));

  const never = {}, neverLines = [];
  for (let i = 0; i < buildToOrder.TEST_BID_AUTO_MAX_WAITS + 5; i++) {
    await buildToOrder.placeTestBid({ root: never, executeBuy, sessionFor, spec, resolveStation: () => 0,
      log: line => neverLines.push(line) });
  }
  assert.equal(never.factionMarkets.buildToOrderTestBidPlaced, true, "gives up: the once-flag is set");
  assert.equal(never.factionMarkets.buildToOrderTestBidWaits, buildToOrder.TEST_BID_AUTO_MAX_WAITS);
  assert.equal(neverLines.filter(line => line.includes("found no such base")).length, 1);
  assert.equal(buys.length, 1, "still only the one order");
});
