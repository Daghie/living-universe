#!/usr/bin/env node
"use strict";

// Find the highest market order id an OLD market daemon ever issued, read-only, over its RPC.
//
// WHY: the b21 market reset installs a fresh seed whose order ids would restart at 1. The
// market-seederv3 `id-floor` step raises them above every old id, and it needs that old maximum
// (`--old-max-order-id`). The server logs cannot give it (no line is written on a normal order
// placement or fill), and nobody may read the world or market database. The daemon itself can:
// it never deletes an order (only the seed builders clear market_orders, before a market goes
// live), so the ids it issued are one contiguous run. One known id, a doubling probe up, then a
// binary search find the last one in about 2 x log2(max) GetOrder calls.
//
// Run it against the OLD daemon started ALONE on a STOPPED COPY of the install, never against
// the owner's live server. It only sends GetOrder. It fails closed: any answer other than an
// order or the exact "order N not found" stops it with no number and a non-zero exit.
//
//   node tools/market-max-order-id.js --port 40111 [--host 127.0.0.1] [--from-order-id N]
//
// Prints `max_order_id=<N>` and the calls it made. Exit 0 = found and below 10,000,000;
// 2 = RPC error; 3 = at or above the cap (1e8, the market escrow slot); 4 = no order found to
// start from; 5 = an order exists in the 1,000 ids above the found maximum (not contiguous);
// 6 = found but at or above the planned floor 10,000,000 (stop and ask).
// Run it only against a scratch daemon started on the BACKUP COPY of the old market database.

const net = require("node:net");

// Sell escrow parks items at 9_200_000_000 + orderID and the market slot ends 1e8 later
// (server/src/services/inventory/marketItemCustody.js), so no valid market has an id this high.
const ORDER_ID_CAP = 100_000_000;
// The b21 recipe's planned id floor: an old maximum at or above it means stop and ask.
const PLANNED_FLOOR = 10_000_000;
// Market review: after the search, every id in max+1 .. max+GAP_CHECK must be missing too.
const GAP_CHECK = 1_000;

class ProbeError extends Error {
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

// `getOrder(id)` resolves true when the order exists, false on the exact "not found" answer, and
// throws on anything else. Ids exist exactly on one contiguous run [first, max].
async function findMaxOrderId({ getOrder, fromOrderId = 0, cap = ORDER_ID_CAP, gapCheck = GAP_CHECK }) {
  const calls = [];
  const exists = async (id) => {
    const found = await getOrder(id);
    calls.push([id, found]);
    return found;
  };
  let low = 0;
  if (fromOrderId > 0) {
    if (fromOrderId >= cap) throw new ProbeError(`--from-order-id ${fromOrderId} is at or above the cap ${cap}`, 3);
    if (!(await exists(fromOrderId))) throw new ProbeError(`--from-order-id ${fromOrderId} does not exist on this daemon`, 4);
    low = fromOrderId;
  } else {
    // A run [first, max] with max >= 2 x first always holds a power of two.
    for (let id = 1; id < cap; id *= 2) {
      if (await exists(id)) { low = id; break; }
    }
    if (!low) throw new ProbeError("no order found by the doubling probe from 1; pass --from-order-id <an existing id>", 4);
  }
  // Gallop up from a known id until an id is missing, then binary search the gap.
  let step = 1, high = 0;
  while (!high) {
    const probe = low + step;
    if (probe >= cap) {
      if (await exists(cap - 1)) throw new ProbeError(`order ${cap - 1} exists: the maximum is at or above the cap ${cap}`, 3);
      high = cap - 1;
    } else if (await exists(probe)) {
      low = probe;
      step *= 2;
    } else {
      high = probe;
    }
  }
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (await exists(middle)) low = middle;
    else high = middle;
  }
  // Rule out a gap above the found maximum: if any of the next ids exists, the run is not one
  // contiguous block and the number cannot be trusted.
  for (let id = low + 1; id <= Math.min(low + gapCheck, cap - 1); id += 1) {
    if (await exists(id)) throw new ProbeError(`order ${id} exists above the found maximum ${low}: ids are not contiguous`, 5);
  }
  return { maxOrderId: low, calls };
}

// Minimal line-JSON RPC client: {id, method, params} out, {id, ok, result | error} back, the
// framing marketDaemonClient.js uses. Kept separate so the tool loads no server config.
function connect({ host, port, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const pending = new Map();
    let buffer = "", nextID = 1;
    socket.setEncoding("utf8");
    socket.once("error", reject);
    socket.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let response;
        try { response = JSON.parse(line); } catch { continue; }
        const entry = pending.get(String(response.id));
        if (!entry) continue;
        pending.delete(String(response.id));
        clearTimeout(entry.timer);
        entry.resolve(response);
      }
    });
    socket.once("connect", () => {
      socket.removeListener("error", reject);
      socket.on("error", (error) => {
        for (const entry of pending.values()) entry.reject(error);
        pending.clear();
      });
      resolve({
        call(method, params) {
          const id = String(nextID++);
          return new Promise((done, fail) => {
            const timer = setTimeout(() => { pending.delete(id); fail(new Error(`${method} timed out`)); }, timeoutMs);
            pending.set(id, { resolve: done, reject: fail, timer });
            socket.write(`${JSON.stringify({ id, method, params })}\n`);
          });
        },
        close() { socket.end(); },
      });
    });
  });
}

function getOrderVia(client) {
  return async (id) => {
    const response = await client.call("GetOrder", { order_id: String(id) });
    if (response.ok !== false) {
      if (!response.result || String(response.result.order_id ?? response.result.row?.order_id ?? id) !== String(id)) {
        throw new ProbeError(`GetOrder ${id} answered something that is not order ${id}`, 2);
      }
      return true;
    }
    if (String(response.error) === `order ${id} not found`) return false;
    throw new ProbeError(`GetOrder ${id} failed: ${response.error}`, 2);
  };
}

function parseArgs(argv) {
  const options = { host: "127.0.0.1", port: 0, fromOrderId: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const [flag, value] = [argv[index], argv[index + 1]];
    if (flag === "--host") { options.host = value; index += 1; }
    else if (flag === "--port") { options.port = Number(value); index += 1; }
    else if (flag === "--from-order-id") { options.fromOrderId = Number(value); index += 1; }
    else throw new ProbeError(`unknown argument ${flag}`, 2);
  }
  if (!Number.isInteger(options.port) || options.port <= 0) throw new ProbeError("--port <market daemon RPC port> is required", 2);
  if (!["127.0.0.1", "localhost", "::1"].includes(options.host)) throw new ProbeError("--host must be loopback", 2);
  if (!Number.isInteger(options.fromOrderId) || options.fromOrderId < 0) throw new ProbeError("--from-order-id must be a positive integer", 2);
  return options;
}

async function main(argv) {
  let client = null;
  try {
    const options = parseArgs(argv);
    client = await connect(options);
    const { maxOrderId, calls } = await findMaxOrderId({ getOrder: getOrderVia(client), fromOrderId: options.fromOrderId });
    console.log(`[market-max-order-id] calls=${calls.length} probes=${calls.map(([id, found]) => `${id}${found ? "+" : "-"}`).join(",")}`);
    if (maxOrderId >= PLANNED_FLOOR) {
      console.error(`[market-max-order-id] STOP: max_order_id ${maxOrderId} is at or above the planned floor ${PLANNED_FLOOR}; ask before raising the floor (it must stay below ${ORDER_ID_CAP})`);
      console.log(`max_order_id=${maxOrderId}`);
      return 6;
    }
    console.log(`max_order_id=${maxOrderId}`);
    return 0;
  } catch (error) {
    console.error(`[market-max-order-id] REFUSED, no number: ${error.message}`);
    return error instanceof ProbeError ? error.exitCode : 2;
  } finally {
    if (client) client.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = { findMaxOrderId, getOrderVia, connect, main, ORDER_ID_CAP, PLANNED_FLOOR, GAP_CHECK, ProbeError };
