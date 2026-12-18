"use strict";

// tools/market-max-order-id.js against a fake market daemon on loopback: the b21 reset recipe
// takes its answer as `market-seederv3 id-floor --old-max-order-id`, so a wrong number would let
// new order ids repeat old ones. Fails closed on every doubt.
//
//   node --test tools/market-max-order-id.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { findMaxOrderId, main, ORDER_ID_CAP, PLANNED_FLOOR, GAP_CHECK } = require("./market-max-order-id");

// A daemon whose orders are exactly the contiguous run [first, max]; `failOn` answers one id with
// another error, `wrongShape` answers one id with a different order.
function fakeDaemon({ first, max, failOn = 0, wrongShape = 0 }) {
  const asked = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const request = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        asked.push(request.method);
        const id = Number(request.params.order_id);
        let response;
        if (request.method !== "GetOrder") response = { id: request.id, ok: false, error: "unexpected method" };
        else if (id === failOn) response = { id: request.id, ok: false, error: "market database is locked" };
        else if (id === wrongShape) response = { id: request.id, ok: true, result: { order_id: String(id + 1), row: {} } };
        else if (id >= first && id <= max) response = { id: request.id, ok: true, result: { order_id: String(id), state: "open", row: { order_id: String(id) } } };
        else response = { id: request.id, ok: false, error: `order ${id} not found` };
        socket.write(`${JSON.stringify(response)}\n`);
      }
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    port: server.address().port, asked, close: () => new Promise((done) => server.close(done)),
  })));
}

async function runTool(args) {
  const lines = [], errors = [];
  const [log, error] = [console.log, console.error];
  console.log = (line) => lines.push(String(line));
  console.error = (line) => errors.push(String(line));
  try {
    return { code: await main(args), lines, errors };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("finds the exact maximum of an id run from 1, over the real socket, using only GetOrder", async () => {
  const daemon = await fakeDaemon({ first: 1, max: 274_351 });
  try {
    const result = await runTool(["--port", String(daemon.port)]);
    assert.equal(result.code, 0, result.errors.join("\n"));
    assert.equal(result.lines.at(-1), "max_order_id=274351");
    assert.ok(daemon.asked.every((method) => method === "GetOrder"));
    assert.ok(daemon.asked.length <= 60 + GAP_CHECK, `calls ${daemon.asked.length}`);
  } finally { await daemon.close(); }
});

test("a run that does not start at 1 is found from a known id; without one it refuses", async () => {
  const daemon = await fakeDaemon({ first: 5_000, max: 5_100 });
  try {
    const found = await runTool(["--port", String(daemon.port), "--from-order-id", "5050"]);
    assert.equal(found.lines.at(-1), "max_order_id=5100");
    const refused = await runTool(["--port", String(daemon.port)]);
    assert.equal(refused.code, 4);
    assert.ok(!refused.lines.some((line) => line.startsWith("max_order_id=")), "no number on refusal");
  } finally { await daemon.close(); }
});

test("any other daemon error or a mismatched answer gives no number and exit 2", async () => {
  for (const fault of [{ failOn: 1024 }, { wrongShape: 512 }]) {
    const daemon = await fakeDaemon({ first: 1, max: 3_000, ...fault });
    try {
      const result = await runTool(["--port", String(daemon.port)]);
      assert.equal(result.code, 2, JSON.stringify(fault));
      assert.ok(!result.lines.some((line) => line.startsWith("max_order_id=")));
    } finally { await daemon.close(); }
  }
});

test("a maximum at or above the 1e8 escrow cap is refused", async () => {
  const result = await findMaxOrderId({ getOrder: async (id) => id <= ORDER_ID_CAP + 5 }).catch((error) => error);
  assert.equal(result.exitCode, 3);
  const below = await findMaxOrderId({ getOrder: async (id) => id <= ORDER_ID_CAP - 2, gapCheck: 0 });
  assert.equal(below.maxOrderId, ORDER_ID_CAP - 2);
});

test("an empty market, a missing --port and a non-loopback host are refused", async () => {
  const empty = await findMaxOrderId({ getOrder: async () => false }).catch((error) => error);
  assert.equal(empty.exitCode, 4);
  assert.equal((await runTool([])).code, 2);
  assert.equal((await runTool(["--port", "40111", "--host", "203.0.113.5"])).code, 2);
});

test("small runs and every maximum near a power of two are exact", async () => {
  for (const max of [1, 2, 3, 4, 7, 8, 9, 1023, 1024, 1025, 9_999_999]) {
    const { maxOrderId } = await findMaxOrderId({ getOrder: async (id) => id >= 1 && id <= max });
    assert.equal(maxOrderId, max);
  }
});

test("an order inside the 1,000 ids above the found maximum means a gap: no number, exit 5", async () => {
  // Ids 1..4000 plus a stray 4500: the search lands on 4000, the gap check finds 4500.
  const gap = await findMaxOrderId({ getOrder: async (id) => (id >= 1 && id <= 4_000) || id === 4_500 }).catch((error) => error);
  assert.equal(gap.exitCode, 5);
  const clean = await findMaxOrderId({ getOrder: async (id) => (id >= 1 && id <= 4_000) || id === 5_001 });
  assert.equal(clean.maxOrderId, 4_000, "an id past the 1,000-id window is not seen; the run is taken as contiguous");
});

test("a maximum at or above the planned 10,000,000 floor prints the number but exits 6 (stop and ask)", async () => {
  const daemon = await fakeDaemon({ first: 1, max: PLANNED_FLOOR + 3 });
  try {
    const result = await runTool(["--port", String(daemon.port)]);
    assert.equal(result.code, 6);
    assert.ok(result.errors.some((line) => line.includes("STOP")));
  } finally { await daemon.close(); }
});
