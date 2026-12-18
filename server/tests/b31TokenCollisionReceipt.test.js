"use strict";

// b31 token-collision stall (R20 ruling 24 Nov, money/stock): a FACTION_TOKEN_COLLISION on a living-economy credit means the pool
// already holds an operation under that token with a DIFFERENT fingerprint. Receipt-lookup, never salt+retry:
//   R1 committed stored op -> settle from the STORED quantities, one WARN, NO new credit (pool total unchanged)
//   R2 no stored op        -> one credit under the same token
//   R3 stored op present but not a committed credit -> no credit, no throw, not adopted (nothing guessed)
//   R4 the daemon-sentence path (isIdentityCollision) is untouched
// R1 is RED on 09800cf0f (success false: the deposit stalls). R2/R3/R4 are GUARD rows (expected green on old too; they pin what the fix must not break). Real in-memory pool.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionEconomy } = require("../src/space/npc/ambientTraffic/livingFactionEconomy");
const { isIdentityCollision } = require("../src/space/npc/ambientTraffic/livingEconomyStockAdjustmentIdentity");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const EMPLOYER = owners.EMPLOYERS.find(row => !row.pirate);
const STATION = 60003925;
const TOKEN = "LEM-test:ore:34";

function setup() {
  const cache = new Map();
  const resources = createFactionResources({
    read: id => {
      if (cache.has(id)) return structuredClone(cache.get(id));
      const children = [...cache].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { cache.set(id, structuredClone(value)); return true; },
    remove: id => cache.delete(id), flush: () => {}, authorize: () => true });
  const port = createFactionEconomy({ ledger: { factionResources: resources, factionAccess: {} }, catalog: { STATIONS: [] },
    getStockRow: () => ({}), adjustStock: () => ({ success: true }) });
  return { resources, port, cache };
}
const credit = (qty, extra = {}) => ({ station: { stationID: STATION }, corporationID: EMPLOYER.corporationID, good: { typeID: 34, priceAnchor: 5 },
  deltaQuantity: qty, adjustmentID: TOKEN, reason: "test", nowMs: 1000, cycleCompletedAtMs: 500, depositCreatedAtMs: 3000, ...extra });
const have = resources => resources.available(EMPLOYER.factionID, 34, STATION);

test("R1: committed stored op with a different fingerprint -> adopted from STORED quantities, no second credit", () => {
  const { resources, port } = setup();
  assert.equal(port.adjustStock(credit(5)).success, true);
  assert.equal(have(resources), 5);
  const logger = require("../src/utils/logger"), originalWarn = logger.warn, warns = [];
  logger.warn = line => { warns.push(String(line)); };
  let result;
  try { result = port.adjustStock(credit(6)); } finally { logger.warn = originalWarn; } // same token, other quantity = the stalled-deposit shape
  assert.equal(warns.filter(line => line.includes("adopted from the stored receipt")).length, 1, "one WARN");
  assert.match(warns.find(line => line.includes("adopted")), /shortfall=1 \(new 6 > stored 5, the difference is not credited\)/);
  assert.ok(!warns.find(line => line.includes("adopted")).includes("excess="), "new > stored: no excess term");
  assert.equal(result.success, true, "the deposit can leave pending");
  assert.equal(result.collisionAdopted, true);
  assert.equal(result.storedItems?.[0]?.quantity, 5, "settles with what really entered stock (stored 5, not the new plan's 6)");
  assert.equal(have(resources), 5, "exactly one credit: the retry added nothing");
  const again = port.adjustStock(credit(6));
  assert.equal(again.success, true);
  assert.equal(have(resources), 5, "and a further pass still adds nothing");
});

test("R2: no stored op -> one credit under the same token", () => {
  const { resources, port } = setup();
  const result = port.adjustStock(credit(6));
  assert.equal(result.success, true);
  assert.equal(result.collisionAdopted, undefined);
  assert.equal(have(resources), 6);
  assert.equal(port.adjustStock(credit(6)).success, true);
  assert.equal(have(resources), 6, "same fingerprint replays, never credits twice");
});

test("R3: a stored op that is not a committed credit (reserved under the token) -> nothing guessed: no credit, no throw, not adopted", () => {
  const { resources, port } = setup();
  resources.credit({ corporationID: EMPLOYER.corporationID, stationID: STATION, token: "seed:1", items: [{ typeID: 34, quantity: 9 }], authority: "test", nowMs: 1 });
  resources.reserve({ corporationID: EMPLOYER.corporationID, stationID: STATION, token: TOKEN, items: [{ typeID: 34, quantity: 2 }], authority: "test", nowMs: 1 });
  const before = have(resources);
  const result = port.adjustStock(credit(6));
  assert.equal(result.success, false);
  assert.equal(result.collisionAdopted, undefined);
  assert.equal(have(resources), before, "no credit under a token that holds a different operation");
});

test("R4 sibling: the daemon sentence still counts as an identity collision; the faction-pool message does not", () => {
  assert.equal(isIdentityCollision({ error: new Error("seed stock adjustment id was already used with a different payload") }), true);
  assert.equal(isIdentityCollision({ error: new Error("FACTION_TOKEN_COLLISION") }), false);
});

test("R5 (source pin): the mining settlement values an adopted receipt with the STORED quantity, and only a committed credit is adopted", () => {
  const fs = require("node:fs"), root = path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic");
  const runtime = fs.readFileSync(path.join(root, "livingEconomyRuntime.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(runtime, /const settledQuantity = result\.collisionAdopted === true\n\s+\? toPositiveInt\(result\.storedItems\?\.find\(row => Number\(row\.typeID\) === Number\(output\.typeID\)\)\?\.quantity, output\.quantity\) : output\.quantity;/);
  assert.match(runtime, /quantity: settledQuantity,/);
  assert.match(runtime, /mineralUnitsRefined \+= settledQuantity;/);
  const economy = fs.readFileSync(path.join(root, "livingFactionEconomy.js"), "utf8");
  assert.match(economy, /stored\.status !== "credited" \|\| !stored\.receiptID \|\| Number\(stored\.corporationID\) !== Number\(employer\.corporationID\)/);
});

test("R1b: stored > new (799998 vs 2 shape) is adopted too, the WARN is emitted but names no shortfall", () => {
  const { resources, port } = setup();
  assert.equal(port.adjustStock(credit(5, { adjustmentID: "LEM-test:ore:99" })).success, true);
  const logger = require("../src/utils/logger"), originalWarn = logger.warn, warns = [];
  logger.warn = line => { warns.push(String(line)); };
  let result;
  try { result = port.adjustStock(credit(2, { adjustmentID: "LEM-test:ore:99" })); } finally { logger.warn = originalWarn; }
  assert.equal(result.collisionAdopted, true);
  assert.equal(result.storedItems[0].quantity, 5);
  const adopted = warns.filter(line => line.includes("adopted from the stored receipt"));
  assert.equal(adopted.length, 1, "the WARN is emitted (it would be silent only if the adoption were)");
  assert.ok(!adopted[0].includes("shortfall="), `no shortfall when stored > new: ${adopted[0]}`);
  assert.match(adopted[0], /excess=3 \(stored 5 > new 2, the stored receipt is kept\)/, `excess named when stored > new: ${adopted[0]}`);
  assert.equal(have(resources), 5, "no credit");
});

test("R6 (R21 M4): a stored op whose corporationID is another corp's is NOT adopted (stays the unchanged failure, no credit)", () => {
  const { resources, port, cache } = setup();
  assert.equal(port.adjustStock(credit(5)).success, true);
  const key = `/factionCustodyByID/${EMPLOYER.corporationID}:${require("node:crypto").createHash("sha256").update(TOKEN).digest("hex")}`; // the pool keys rows by the token's sha256
  assert.ok(cache.has(key), "the stored operation row exists in the cache (a wrong key form fails here, loudly)");
  cache.set(key, { ...cache.get(key), corporationID: EMPLOYER.corporationID + 1 });
  const result = port.adjustStock(credit(6));
  assert.equal(result.success, false);
  assert.equal(result.collisionAdopted, undefined);
  assert.equal(have(resources), 5);
});

test("R7 (R21 SHOULD): a stored op that holds no line of the retried type is NOT adopted", () => {
  const { resources, port } = setup();
  assert.equal(port.adjustStock(credit(5)).success, true); // type 34 under TOKEN
  const other = port.adjustStock({ ...credit(6), good: { typeID: 35, priceAnchor: 5 } }); // same token, type 35
  assert.equal(other.success, false);
  assert.equal(other.collisionAdopted, undefined);
  assert.equal(have(resources), 5);
  assert.equal(resources.available(EMPLOYER.factionID, 35, STATION), 0, "nothing credited for the other type");
});

test("R8 (R21 A'): a stored receipt that PREDATES the deposit (older cycle, reused ID) is NOT adopted: stale marker for the salt path, no credit", () => {
  const { resources, port } = setup();
  assert.equal(port.adjustStock(credit(5)).success, true); // stored createdAtMs = 1000
  const result = port.adjustStock(credit(6, { cycleCompletedAtMs: 2000 })); // this deposit started AFTER that credit
  assert.equal(result.success, false);
  assert.equal(result.staleReceipt, true, "marked so the runtime takes the collision-epoch (salt) path");
  assert.equal(result.collisionAdopted, undefined);
  assert.equal(have(resources), 5, "this call credited nothing");
  // the salted retry (the runtime's next pass) credits the new cycle once under its own token
  const salted = port.adjustStock(credit(6, { cycleCompletedAtMs: 2000, adjustmentID: `${TOKEN}:r1` }));
  assert.equal(salted.success, true);
  assert.equal(have(resources), 11);
});

test("R9: a stored receipt written at the SAME instant the deposit started belongs to it (>=): adopted", () => {
  const { resources, port } = setup();
  assert.equal(port.adjustStock(credit(5)).success, true); // 1000
  const result = port.adjustStock(credit(6, { cycleCompletedAtMs: 1000 }));
  assert.equal(result.collisionAdopted, true);
  assert.equal(have(resources), 5);
});

test("R10: no usable deposit start (missing) -> unchanged failure: not adopted, not stale-marked, no credit", () => {
  const { resources, port } = setup();
  assert.equal(port.adjustStock(credit(5)).success, true);
  const result = port.adjustStock(credit(6, { cycleCompletedAtMs: undefined }));
  assert.equal(result.success, false);
  assert.equal(result.collisionAdopted, undefined);
  assert.equal(result.staleReceipt, undefined);
  assert.equal(have(resources), 5);
});

test("R11 (source pin): the runtime passes the cycle's completion time and treats a stale receipt like an identity collision (collision-epoch salt)", () => {
  const fs = require("node:fs"), root = path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic");
  const runtime = fs.readFileSync(path.join(root, "livingEconomyRuntime.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(runtime, /cycleCompletedAtMs: toPositiveInt\(deposit\.cycleCompletedAtMs, 0\) \|\|/);
  assert.match(runtime, /cycleCompletedAtMs: require\("\.\.\/\.\.\/\.\.\/_secondary\/miningCycleFloor"\)\.cycleTime\(manifest\),/);
  assert.match(runtime, /if \(isIdentityCollision\(result\) \|\| result\.staleReceipt === true\) \{/);
  const economy = fs.readFileSync(path.join(root, "livingFactionEconomy.js"), "utf8");
  assert.match(economy, /if \(storedAtMs < cycleDoneMs\) return \{ stale: true \};/);
});

test("R12 (G2): highestMiningCycle = the highest cycle with a custody row for ONE flight in ONE run (other flights/runs ignored, 0 when none)", () => {
  const { resources } = setup();
  const put = (token) => resources.credit({ corporationID: EMPLOYER.corporationID, stationID: STATION, token, items: [{ typeID: 34, quantity: 1 }], authority: "test", nowMs: 1 });
  assert.equal(resources.highestMiningCycle("living_flight_0056", "111"), 0);
  put("LEM-living_flight_0056:mining:111:000003:ore:34");
  put("LEM-living_flight_0056:mining:111:000137:ore:34");
  put("LEM-living_flight_0056:mining:111:000009:ore:35");
  put("LEM-living_flight_0057:mining:111:000500:ore:34"); // other flight
  put("LEM-living_flight_0056:mining:222:000900:ore:34"); // other run
  assert.equal(resources.highestMiningCycle("living_flight_0056", "111"), 137);
  assert.equal(resources.highestMiningCycle("living_flight_0056", "222"), 900);
  assert.equal(resources.highestMiningCycle("living_flight_0099", "111"), 0);
});

test("R13 (source pin): the runtime wires the cycle-floor module at BOTH collision sites (stale on the failure branch, adopted/stale before the credit is recorded)", () => {
  const fs = require("node:fs"), root = path.join(__dirname, "..", "src");
  const runtime = fs.readFileSync(path.join(root, "space", "npc", "ambientTraffic", "livingEconomyRuntime.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(runtime, /require\("\.\.\/\.\.\/\.\.\/_secondary\/miningCycleFloor"\)\.raiseCycleFloor\(/);
  assert.match(runtime, /raiseMiningCycleFloor\(livingState, prepared\.deposit, result\);\n\s+creditedTypeIDs\.add/);
  assert.match(runtime, /if \(result\.staleReceipt === true\) raiseMiningCycleFloor\(livingState, prepared\.deposit, result\);/);
});

test("R14 (R21 row): after a stale or adopted collision the flight's NEXT minted cycle is above the highest custody row; once per flight-run; only upwards", () => {
  const { raiseCycleFloor } = require("../src/_secondary/miningCycleFloor");
  const { resources } = setup();
  const credit1 = token => resources.credit({ corporationID: EMPLOYER.corporationID, stationID: STATION, token, items: [{ typeID: 34, quantity: 1 }], authority: "test", nowMs: 1 });
  credit1("LEM-living_flight_0056:mining:111:000137:ore:34");
  credit1("LEM-living_flight_0056:mining:111:000009:ore:35");
  const flight = { flightID: "living_flight_0056", miningCycleNumber: 8 }; // rewound: the next mint would be 9 (= a used cycle)
  const deposit = { cycleID: "living_flight_0056:mining:111:000009", assignedFlightID: "living_flight_0056" };
  const checked = new Set(), dirty = [], warns = []; let lookups = 0;
  const call = result => raiseCycleFloor({ deposit, result, checked, flightOf: () => flight,
    highestMiningCycle: (f, r) => { lookups += 1; return resources.highestMiningCycle(f, r); }, markDirty: x => dirty.push(x.flightID), warn: l => warns.push(l) });
  assert.equal(call({ success: true }), false, "a plain success (no collision) changes nothing");
  assert.equal(flight.miningCycleNumber, 8);
  assert.equal(call({ success: false, staleReceipt: true }), true);
  assert.equal(flight.miningCycleNumber, 137);
  assert.ok(flight.miningCycleNumber + 1 > 137, "the next minted cycle (138) is above the highest custody row");
  assert.deepEqual(dirty, ["living_flight_0056"], "marked dirty once");
  assert.equal(warns.length, 1);
  assert.equal(call({ success: true, collisionAdopted: true }), false, "once per flight-run per boot: no second scan");
  assert.equal(lookups, 1);
  // only upwards: a counter already past the highest row is left alone (fresh checked set = a new boot)
  flight.miningCycleNumber = 500;
  assert.equal(raiseCycleFloor({ deposit, result: { collisionAdopted: true }, checked: new Set(), flightOf: () => flight,
    highestMiningCycle: (f, r) => resources.highestMiningCycle(f, r), markDirty: () => assert.fail("must not dirty"), warn: () => {} }), false);
  assert.equal(flight.miningCycleNumber, 500);
  // a failing lookup keeps the deposit's own cycle as the floor
  const other = { flightID: "living_flight_0056", miningCycleNumber: 1 };
  raiseCycleFloor({ deposit, result: { staleReceipt: true }, checked: new Set(), flightOf: () => other,
    highestMiningCycle: () => { throw new Error("scan failed"); }, markDirty: () => {}, warn: () => {} });
  assert.equal(other.miningCycleNumber, 9);
});

test("R17 (R21 double-credit guard): a deposit RE-CREATED later (createdAtMs newer than the stored credit) for an OPEN manifest whose cycle completed BEFORE that credit is adopted, never salted", () => {
  const { resources, port } = setup();
  assert.equal(port.adjustStock(credit(5)).success, true); // stored createdAtMs = 1000; cycle completed at 500; deposit re-created at 3000
  const result = port.adjustStock(credit(6, { cycleCompletedAtMs: 500, depositCreatedAtMs: 3000 })); // other quantity = a real collision (equal would just replay)
  assert.equal(result.collisionAdopted, true);
  assert.equal(result.staleReceipt, undefined, "judging by the deposit row's createdAtMs (3000 > 1000) would salt and credit the same ore twice");
  assert.equal(have(resources), 5);
});

test("R3b (SHOULD, behaviour): a stored op with a receiptID but a status other than 'credited' is NOT adopted - the status clause bites on its own", () => {
  const { resources, port, cache } = setup();
  assert.equal(port.adjustStock(credit(5)).success, true);
  const key = `/factionCustodyByID/${EMPLOYER.corporationID}:${require("node:crypto").createHash("sha256").update(TOKEN).digest("hex")}`;
  assert.ok(cache.has(key), "the stored operation row exists in the cache");
  assert.ok(cache.get(key).receiptID, "it carries a receiptID, so only the status clause can refuse it");
  cache.set(key, { ...cache.get(key), status: "pending" });
  const result = port.adjustStock(credit(6));
  assert.equal(result.success, false);
  assert.equal(result.collisionAdopted, undefined);
  assert.equal(have(resources), 5, "no credit");
});
