"use strict";

// b29 perf M4 (PLAN-perf-scale-20261119 §3): the market daemon client counts calls per method
// (requests, answers, failures, request/response bytes, round-trip ms) for each 10 s
// runtime-performance window, so the daemon's ~0.4 GB/h of writes can be attributed.
// Measurement only: a call's result and errors are unchanged.

// Must precede every product import.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const counters = require(path.join(repoRoot, "server/src/services/market/marketCallCounters"));
const { MarketDaemonClient } = require(path.join(repoRoot, "server/src/services/market/marketDaemonClient"));
const perfCountersTelemetry = require(path.join(repoRoot, "server/src/space/perfCountersTelemetry"));

function connectedClient(options = {}) {
  const client = new MarketDaemonClient({ requestTimeoutMs: 15000, ...options });
  const written = [];
  client._socket = {
    destroyed: false,
    writable: true,
    write(text, _encoding, callback) { written.push(text); if (callback) callback(); return true; },
  };
  client._connected = true;
  return { client, written };
}

test("requests and answers are counted per method and the window clears when taken", async () => {
  counters._testing.reset(1_000);
  const { client, written } = connectedClient();
  const first = client._sendRequest("PlaceOrder", { typeID: 34, quantity: 10 });
  const second = client._sendRequest("PlaceOrder", { typeID: 35, quantity: 1 });
  const third = client._sendRequest("GetOrders", { regionID: 1 });
  assert.equal(written.length, 3);
  client._handleResponseLine(JSON.stringify({ id: "1", ok: true, result: { orderID: 7 } }));
  client._handleResponseLine(JSON.stringify({ id: "2", ok: false, error: "database is locked" }));
  client._handleResponseLine(JSON.stringify({ id: "3", ok: true, result: { orders: [1, 2, 3] } }));
  assert.deepEqual(await first, { orderID: 7 }, "the answer is unchanged");
  await assert.rejects(second, /database is locked/);
  assert.deepEqual(await third, { orders: [1, 2, 3] });

  const window = counters.takeWindow(11_000);
  assert.equal(window.windowMs, 10_000);
  assert.equal(window.calls, 3);
  assert.equal(window.methods[0].method, "PlaceOrder", "most calls first");
  const place = window.methods[0];
  assert.equal(place.calls, 2);
  assert.equal(place.answered, 1);
  assert.equal(place.failed, 1);
  assert.equal(place.requestBytes, written[0].length - 1 + written[1].length - 1);
  assert.ok(place.responseBytes > 0);
  const orders = window.methods.find(row => row.method === "GetOrders");
  assert.equal(orders.calls, 1);
  assert.equal(orders.answered, 1);
  assert.equal(window.cumulative.calls, 3);

  const next = counters.takeWindow(21_000);
  assert.equal(next.calls, 0);
  assert.deepEqual(next.methods, []);
  assert.equal(next.cumulative.calls, 3, "cumulative totals survive the window");
  // Per method too, so a history that keeps one window in six can still difference two lines.
  const cumulativePlace = next.cumulative.methods.find(row => row.method === "PlaceOrder");
  assert.equal(cumulativePlace.calls, 2);
  assert.equal(cumulativePlace.answered, 1);
  assert.equal(cumulativePlace.failed, 1);
  assert.equal(cumulativePlace.requestBytes, place.requestBytes);
  assert.equal(next.cumulative.methods.find(row => row.method === "GetOrders").calls, 1);
});

test("a timed-out request counts as a failed answer", async () => {
  counters._testing.reset();
  const { client } = connectedClient({ requestTimeoutMs: 20 });
  await assert.rejects(client._sendRequest("ModifyOrder", { orderID: 1 }), /timed out/);
  const row = counters.takeWindow().methods.find(entry => entry.method === "ModifyOrder");
  assert.equal(row.calls, 1);
  assert.equal(row.failed, 1);
  assert.equal(row.answered, 0);
});

test("method names past the limit are counted under other", () => {
  counters._testing.reset();
  for (let index = 0; index < counters.METHOD_LIMIT + 5; index += 1) counters.recordRequest(`M${index}`, 10);
  const window = counters.takeWindow();
  assert.equal(window.methods.length, counters.METHOD_LIMIT + 1);
  assert.equal(window.methods.find(row => row.method === "other").calls, 5);
  assert.equal(window.calls, counters.METHOD_LIMIT + 5);
  assert.equal(window.cumulative.methods.length, counters.METHOD_LIMIT + 1, "the cumulative rows are bounded the same way");
});

test("the runtime-performance capture takes the market window", () => {
  counters._testing.reset();
  counters.recordRequest("GetOrderEvents", 40);
  const captured = perfCountersTelemetry.capture(Date.now(), { readLivingUniverseHolders: () => null });
  assert.equal(captured.market.calls, 1);
  assert.equal(captured.market.methods[0].method, "GetOrderEvents");
  assert.equal(counters.takeWindow().calls, 0, "the capture cleared the window");
});
