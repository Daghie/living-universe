"use strict";

// tools/standard-market/add-seed-lines.js: plan and write rules against a fake market daemon.
// No database, no daemon process. The v2 and v3 data files are checked against the real item table when
// the reference data is linked (skipped on a bare checkout).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const tool = require("./add-seed-lines");

const TYPES = new Map([
  ["Astrahus Upwell Quantum Core", { typeID: 56201, basePrice: 600_000_000 }],
  ["Keepstar Upwell Quantum Core", { typeID: 56207, basePrice: 30_000_000_000 }],
]);
const SPEC = { version: "v2", priceFactor: 1.25,
  stations: [{ stationID: 60003760 }, { stationID: 60008494 }],
  items: [{ name: "Astrahus Upwell Quantum Core", quantity: 10 }, { name: "Keepstar Upwell Quantum Core", quantity: 1 }] };

// A daemon with seed rows keyed station:type; create_only never touches an existing row.
function fakeDaemon(rows = {}) {
  const calls = [];
  return {
    calls, rows,
    async call(method, params) {
      calls.push({ method, params: JSON.parse(JSON.stringify(params)) });
      if (method === "GetSeedStocks") {
        return params.keys.map(key => rows[`${key.station_id}:${key.type_id}`]).filter(Boolean);
      }
      if (method === "AdjustSeedStocks") {
        return params.adjustments.map(adj => {
          const key = `${adj.station_id}:${adj.type_id}`;
          if (rows[key] && adj.create_only) return { ...rows[key], applied: false };
          if (!rows[key] && !adj.allow_create) throw Error("no row");
          rows[key] = { station_id: adj.station_id, type_id: adj.type_id, quantity: adj.new_quantity, price: adj.new_price };
          return { ...rows[key], applied: true };
        });
      }
      throw Error(`unexpected ${method}`);
    },
  };
}
const quiet = () => {};

test("lines resolve by item name; price = SDE base x factor; an unknown name stops the run", () => {
  const lines = tool.resolveLines(SPEC, TYPES);
  assert.equal(lines.length, 4);
  assert.deepEqual(lines[0], { stationID: 60003760, typeID: 56201, name: "Astrahus Upwell Quantum Core", quantity: 10, price: 750_000_000 });
  assert.equal(lines[3].price, 37_500_000_000);
  assert.throws(() => tool.resolveLines({ ...SPEC, items: [{ name: "Astrahus Quantum Core", quantity: 1 }] }, TYPES), /unknown item name/);
  assert.throws(() => tool.resolveLines({ ...SPEC, items: [{ name: "Astrahus Upwell Quantum Core", quantity: 0 }] }, TYPES), /positive integer/);
});

test("dry run reads the lines and writes nothing", async () => {
  const daemon = fakeDaemon();
  const result = await tool.run({ spec: SPEC, typesByName: TYPES, client: daemon, log: quiet });
  assert.equal(result.plan.create.length, 4);
  assert.deepEqual(daemon.calls.map(call => call.method), ["GetSeedStocks"]);
});

test("write creates missing lines create-only with fixed adjustment IDs, fills an empty row, never touches a stocked one", async () => {
  const daemon = fakeDaemon({
    "60003760:56207": { station_id: 60003760, type_id: 56207, quantity: 0, price: 1 },          // empty preset row
    "60008494:56201": { station_id: 60008494, type_id: 56201, quantity: 4, price: 900_000_000 },// already stocked
  });
  const result = await tool.run({ spec: SPEC, typesByName: TYPES, client: daemon, write: true, log: quiet });
  assert.equal(result.plan.create.length, 2);
  assert.equal(result.plan.fill.length, 1);
  assert.equal(result.plan.keep.length, 1);
  const write = daemon.calls.find(call => call.method === "AdjustSeedStocks").params.adjustments;
  assert.ok(write.filter(adj => adj.create_only).every(adj => adj.allow_create === true));
  assert.deepEqual(write.map(adj => adj.adjustment_id).sort(),
    ["sm-v2:60003760:56201", "sm-v2:60003760:56207", "sm-v2:60008494:56207"]);
  const fill = write.find(adj => adj.adjustment_id === "sm-v2:60003760:56207");
  assert.equal(fill.create_only, undefined, "an empty row is filled by a normal adjustment");
  assert.deepEqual(daemon.rows["60008494:56201"], { station_id: 60008494, type_id: 56201, quantity: 4, price: 900_000_000 },
    "the stocked v1 line is unchanged");
  assert.equal(daemon.rows["60003760:56201"].quantity, 10);
});

test("a re-run after a write changes nothing", async () => {
  const daemon = fakeDaemon();
  await tool.run({ spec: SPEC, typesByName: TYPES, client: daemon, write: true, log: quiet });
  daemon.calls.length = 0;
  const again = await tool.run({ spec: SPEC, typesByName: TYPES, client: daemon, write: true, log: quiet });
  assert.equal(again.plan.keep.length, 4);
  assert.equal(daemon.calls.some(call => call.method === "AdjustSeedStocks"), false);
});

test("a write the daemon did not apply fails the run", async () => {
  const daemon = fakeDaemon();
  const call = daemon.call;
  daemon.call = async (method, params) => (method === "AdjustSeedStocks"
    ? params.adjustments.map(adj => ({ ...adj, applied: false })) : call(method, params));
  await assert.rejects(tool.run({ spec: SPEC, typesByName: TYPES, client: daemon, write: true, log: quiet }), /not at the planned quantity/);
});

test("an empty row this version filled before (bought out since) is kept, not refilled, and does not fail the run", async () => {
  const daemon = fakeDaemon({
    "60003760:56201": { station_id: 60003760, type_id: 56201, quantity: 0, price: 750_000_000 },   // v2 filled it, sold out
    "60003760:56207": { station_id: 60003760, type_id: 56207, quantity: 0, price: 1 },             // empty preset row
  });
  const used = new Set(["sm-v2:60003760:56201"]);   // the daemon's adjustment log from the earlier install
  const call = daemon.call;
  daemon.call = async (method, params) => {
    if (method !== "AdjustSeedStocks") return call(method, params);
    const fresh = await call(method, { adjustments: params.adjustments.filter(adj => !used.has(adj.adjustment_id)) });
    return params.adjustments.map(adj => (used.has(adj.adjustment_id)
      ? { station_id: adj.station_id, type_id: adj.type_id, quantity: adj.new_quantity, price: adj.new_price, applied: false }
      : fresh.shift()));
  };
  const result = await tool.run({ spec: SPEC, typesByName: TYPES, client: daemon, write: true, log: quiet });
  assert.deepEqual(result.soldOut.map(({ line }) => `${line.stationID}:${line.typeID}`), ["60003760:56201"]);
  assert.equal(daemon.rows["60003760:56201"].quantity, 0, "the bought-out line is not refilled");
  assert.equal(daemon.rows["60003760:56207"].quantity, 1, "the never-filled empty row is filled");
});

test("the client refuses a daemon that is not on loopback", () => {
  assert.throws(() => tool.createRpcClient({ host: "198.51.100.10" }), /non-loopback/);
});

test("readSpec refuses a data file with no stations yet, or with a repeated or bad station ID", () => {
  const fs2 = require("node:fs"), os = require("node:os");
  const dir = fs2.mkdtempSync(path.join(os.tmpdir(), "sm-spec-"));
  const write = (name, value) => { const file = path.join(dir, name); fs2.writeFileSync(file, JSON.stringify(value)); return file; };
  try {
    assert.throws(() => tool.readSpec(write("empty.json", { ...SPEC, stations: [], stationsSource: "generated" })), /no stations yet \(generated\)/);
    assert.throws(() => tool.readSpec(write("dup.json", { ...SPEC, stations: [{ stationID: 1 }, { stationID: 1 }] })), /unique/);
    assert.throws(() => tool.readSpec(write("bad.json", { ...SPEC, stations: [{ stationID: "x" }] })), /positive and unique/);
    assert.equal(tool.readSpec(write("ok.json", SPEC)).stations.length, 2);
  } finally { fs2.rmSync(dir, { recursive: true, force: true }); }
});

const typesFile = path.join(__dirname, "../../_local/gameStore/data/itemTypes/data.json");
test("v2-citadel-cores.json: the owner's decisions (10/3/1 per hub, x1.25) and 8 Upwell Quantum Cores per regional hub",
  { skip: fs.existsSync(typesFile) ? false : "no reference data (_local/gameStore/data/itemTypes)" }, () => {
    const file = path.join(__dirname, "v2-citadel-cores.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(raw.priceFactor, 1.25);
    assert.deepEqual(raw.items.map(item => item.quantity), [10, 10, 10, 3, 3, 3, 1, 1]);
    if (raw.stations.length === 0) {
      assert.throws(() => tool.readSpec(file), /no stations yet/, "the hub list is generated before any write");
      return;
    }
    const lines = tool.resolveLines(tool.readSpec(file), tool.loadTypesByName(typesFile));
    assert.equal(lines.length, 8 * raw.stations.length);
    assert.deepEqual([...new Set(lines.map(line => line.typeID))].sort(), [56201, 56202, 56203, 56204, 56205, 56206, 56207, 56208]);
  });

test("v3-pi-command-centers.json: OWNER ORDER 12 (22 Nov 2026), the 8 published command centers x10 at the v2 hubs, x1.25",
  { skip: fs.existsSync(typesFile) ? false : "no reference data (_local/gameStore/data/itemTypes)" }, () => {
    const file = path.join(__dirname, "v3-pi-command-centers.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const v2 = JSON.parse(fs.readFileSync(path.join(__dirname, "v2-citadel-cores.json"), "utf8"));
    assert.equal(raw.version, "v3");
    assert.equal(raw.priceFactor, 1.25);
    assert.deepEqual(raw.stations, v2.stations, "the same 37 regional hubs as v2");
    assert.deepEqual(raw.items.map(item => item.quantity), [10, 10, 10, 10, 10, 10, 10, 10]);
    const lines = tool.resolveLines(tool.readSpec(file), tool.loadTypesByName(typesFile));
    assert.equal(lines.length, 8 * 37);
    assert.deepEqual([...new Set(lines.map(line => line.typeID))].sort(), [2254, 2524, 2525, 2533, 2534, 2549, 2550, 2551]);
    assert.ok(lines.every(line => line.price === 112_500), "90,000 ISK base x 1.25");
  });
