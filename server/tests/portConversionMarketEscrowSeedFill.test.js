// Port 261126.2 (R7e): LU's faction-purchase sagas carry keys the stock pendingFill shape does not (factionTradeID, factionAnchor,
// orderSource, keepRemaining, buyerFactionID, ...). On a typed store the upsert of such a 'seed-fill-N' row was refused
// ("Invalid market fill operation field or shape", G1-B2 28 Nov 21:37 UTC) and LU stopped saving marketEscrow.
// market1 (9aaa40cd): orderSource is set on EVERY seeded buy saga (marketProxyService.js:5375), so ordinary seed buys are refused too.
// Red on 303a88b57; green with the LU keys as columns of market_fill_operations. A stock-only saga still saves.
"use strict";

require("./helpers/isolatedGameStore");

const assert = require("node:assert/strict");
const test = require("node:test");
const Database = require("better-sqlite3");
const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");

const ISO = "2026-11-28T21:37:00.000Z";
function stockSaga() {
  return {
    schemaVersion: 1, direction: "buyer-consumes-seed-sell", sagaID: 51, anchorOrderID: "seed-fill-51",
    operationKey: "market:buyer-consumes-seed-sell:ns:51", status: "forward", orderID: "9000000001",
    buyerCharacterID: 98000001, buyerWalletID: 98000001, buyerIsCorp: false, buyerAccountKey: null,
    destinationStationID: 60003760, typeID: 34, tradedQuantity: 10, availableQuantity: 100, orderPrice: 5.5,
    grossCost: 55, stationMarketOwnerID: 1000001, chargeBuyerWallet: false, crossingOrderID: null,
    crossingOrderPrice: 0, crossingAvailableQuantity: 0, priceImprovementRefund: 0, buyerDebited: false,
    priceImprovementRefunded: false, daemonAttempted: false, fillResponse: null, crossingDaemonAttempted: false,
    crossingFillResponse: null, delivered: false, deliveryChanges: [], createdAt: ISO, updatedAt: ISO,
  };
}
const BROKER_FEE = { amount: 12.5, securityTaxAmount: 1.25, side: "buy", stationID: 60003760, marketOwnerID: 1000001,
  characterID: 98000001, payer: { id: 98000001, isCorp: false, accountKey: null } };
const luSaga = () => ({
  ...stockSaga(), orderSource: "seed", factionAnchor: { orderId: "seed-fill-51", escrowType: "seed-fill" },
  keepRemaining: 25, factionTradeID: 77, buyerFactionID: 500001, factionCompleted: false,
});
const record = (saga) => ({ orderId: "seed-fill-51", escrowType: "seed-fill", escrowState: "active", pendingFill: saga, updatedAt: ISO });

function save(db, doc) {
  db.prepare('INSERT INTO "marketEscrow"(key, json) VALUES (?, ?)').run("seed-fill-51", JSON.stringify(doc));
  return JSON.parse(db.prepare('SELECT json FROM "marketEscrow" WHERE key = ?').get("seed-fill-51").json);
}
function open() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  installRuntimeTable(db, "marketEscrow", "marketEscrowSchema.js");
  return db;
}

test("a stock-only seed-fill saga saves and reads back (control; passes on 303a88b57 too)", () => {
  const doc = record(stockSaga());
  assert.deepStrictEqual(save(open(), doc).pendingFill, doc.pendingFill);
});

test("an ordinary seeded BUY saga (orderSource + initialOrderBrokerFee*, no faction keys) saves and reads back equal", () => {
  const doc = record({ ...stockSaga(), orderSource: "seed", initialOrderBrokerFee: BROKER_FEE, initialOrderBrokerFeeDebited: true, initialOrderSecurityTaxDebited: false });
  assert.deepStrictEqual(save(open(), doc).pendingFill, doc.pendingFill);
});

test("an LU faction seed-fill saga (factionTradeID, factionAnchor, orderSource, keepRemaining, buyerFactionID) saves and reads back equal", () => {
  const doc = record(luSaga());
  assert.deepStrictEqual(save(open(), doc).pendingFill, doc.pendingFill);
});

test("completion flags added later (factionCompleted, livingEconomySettled) round-trip too", () => {
  const doc = record({ ...luSaga(), factionCompleted: true, livingEconomySettled: true, status: "forward" });
  assert.deepStrictEqual(save(open(), doc).pendingFill, doc.pendingFill);
});

// R29 rows (2) and (3).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// (2) A legacy .12 store holding an in-flight faction/seed saga converts (no refusal) and reads back equal.
test("converter: a legacy marketEscrow with an in-flight LU faction saga converts and reads back equal", () => {
  const { convertTable } = require("../src/gameStore/migrateSharedStore");
  const doc = { ...record(luSaga()), orderId: "seed-fill-51" };
  const legacy = new Database(":memory:");
  legacy.exec('CREATE TABLE "marketEscrow" (key TEXT PRIMARY KEY, json TEXT NOT NULL)');
  const insert = legacy.prepare('INSERT INTO "marketEscrow"(key, json) VALUES (?, ?)');
  insert.run("_meta", JSON.stringify({ nextSagaID: 52, idempotencyNamespace: "ns" }));
  insert.run("seed-fill-51", JSON.stringify(doc));
  const careerPlan = require("../src/gameStore/careerSaveRetirement").prepare(() => []);
  assert.equal(convertTable(legacy, "marketEscrow", "marketEscrowSchema.js", [], [], [], careerPlan), 2);
  const back = JSON.parse(legacy.prepare('SELECT json FROM "marketEscrow" WHERE key = ?').get("seed-fill-51").json);
  assert.deepStrictEqual(back.pendingFill, doc.pendingFill);
});

// (3) After a restart (close + re-init of the typed store) the stored saga still carries what recoverPendingSeedMarketFillSagas
// (marketProxyService.js) and executeSeedSellFillSaga read: direction, typeID, status, factionTradeID, factionAnchor, keepRemaining.
// The recover function itself is not run here (it needs the market proxy runtime); this row proves the data it reads survives.
test("restart: the saga row read back after close + init keeps the keys recovery reads", (t) => {
  const sqliteStore = require("../src/gameStore/sqliteStore");
  const { APPLICATION_ID, SCHEMA_VERSION } = require("../src/gameStore/shared-schema/version");
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "escrowrestart-"));
  const file = path.join(dir, "store.sqlite");
  const seed = new Database(file);
  seed.pragma(`application_id = ${APPLICATION_ID}`); seed.pragma(`user_version = ${SCHEMA_VERSION}`); seed.pragma("foreign_keys = ON");
  installRuntimeTable(seed, "marketEscrow", "marketEscrowSchema.js");
  seed.close();
  t.after(() => { sqliteStore.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const doc = { ...record(luSaga()), orderId: "seed-fill-51" };
  sqliteStore.init(file);
  sqliteStore.applyDirectBatch("marketEscrow", [["seed-fill-51", JSON.stringify(doc)]], []);
  sqliteStore.close();
  sqliteStore.init(file); // restart
  const loaded = sqliteStore.loadExistingTableObject("marketEscrow")["seed-fill-51"];
  assert.ok(loaded, "the seed-fill row survives the restart");
  const saga = loaded.pendingFill;
  assert.equal(saga.direction, "buyer-consumes-seed-sell");
  assert.equal(saga.status, "forward");
  assert.equal(saga.typeID, 34);
  assert.equal(saga.factionTradeID, 77);
  assert.deepStrictEqual(saga.factionAnchor, { orderId: "seed-fill-51", escrowType: "seed-fill" });
  assert.equal(saga.keepRemaining, 25);
  assert.deepStrictEqual(saga, doc.pendingFill);
});

test("an OBJECT initialOrderBrokerFee (real shape: payer{...}, securityTaxAmount) and item legs with leg.restored save and read back equal", () => {
  const leg = { sourceItem: { itemID: 1, typeID: 34, quantity: 10 }, quantity: 10, reserveKey: "k:reserve:0", releaseKey: "k:release:0",
    consumeKey: "k:consume:0", destinationItem: null, reserveChanges: [], reserved: true, released: false, consumed: false, restored: true };
  const doc = record({ ...stockSaga(), itemLegs: [leg], orderSource: "player", initialOrderBrokerFee: BROKER_FEE, initialOrderBrokerFeeDebited: true });
  assert.deepStrictEqual(save(open(), doc).pendingFill, doc.pendingFill);
});

// F2 (R29): key census. Every key the real saga builders / 'saga.X =' / item-leg writers produce must be a column; a NEW uncovered key
// in either writer file fails this row until its column exists. Pinned counts catch a census that silently found nothing.
// Port 261223.2: LU's own saga steps (faction sale to a player's bid, refusal, orphan) live in _secondary/marketProxyAddOns.js, inside
// one factory function: that text is moved one level (two spaces) left, so the same patterns read both files.
const SAGA_WRITERS = ["services/market/marketProxyService.js", "_secondary/marketProxyAddOns.js"];
const SRC = path.join(__dirname, "../src");
const lf = (file) => fs.readFileSync(path.join(SRC, file), "utf8").replace(/\r/g, "");
const sagaWriterText = () => SAGA_WRITERS
  .map((file) => (file.startsWith("_secondary/") ? lf(file).replace(/^ {2}/gm, "") : lf(file)))
  .join("\n");

test("census: no other market or add-on file writes a saga status (the two census files are all of them)", () => {
  const found = ["services/market", "_secondary", "_secondary/phantomBids"].flatMap((dir) => fs.readdirSync(path.join(SRC, dir))
    .filter((name) => name.endsWith(".js")).map((name) => `${dir}/${name}`))
    .filter((file) => /\bsaga\.status\s*=[^=]/.test(lf(file)));
  assert.deepStrictEqual(found.sort(), [...SAGA_WRITERS].sort());
});

test("census: every saga / item-leg / hold key written by the market proxy and its LU add-on is a column (pinned)", () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/\r/g, "");
  const src = sagaWriterText();
  const schema = read("../src/gameStore/shared-schema/marketEscrowSchema.js");
  const section = (from, to) => schema.slice(schema.indexOf(from), schema.indexOf(to));
  const names = (text) => new Set([...text.matchAll(/\["(\w+)", *"\w+", *"\w+"\]/g)].map(m => m[1]));
  const fillFields = names(section("const fillFields", "const itemFields"));
  const itemFields = names(section("const itemFields", "const holdFields"));
  const holdFields = names(section("const holdFields", "const allocatorFields"));

  const sagaKeys = new Set();
  const builders = [...src.matchAll(/function (build\w*Saga)\b[\s\S]*?\n}\n/g)];
  for (const m of builders) {
    const ret = m[0].slice(m[0].lastIndexOf("return {"));
    for (const k of ret.matchAll(/^    (\.\.\.)?(\w+)\s*[:,]/gm)) if (!k[1]) sagaKeys.add(k[2]);
  }
  for (const m of src.matchAll(/\bsaga\.(\w+)\s*=[^=]/g)) sagaKeys.add(m[1]);
  const legKeys = new Set([...src.matchAll(/\bleg\.(\w+)\s*=[^=]/g)].map(m => m[1]));
  const pushed = src.slice(src.indexOf("itemLegs.push({"), src.indexOf("});", src.indexOf("itemLegs.push({")));
  for (const k of pushed.matchAll(/^ {6}(\w+)\s*[:,]/gm)) legKeys.add(k[1]);
  const holdBlock = src.slice(src.indexOf("terminalSettlementHold: {"), src.indexOf("},", src.indexOf("terminalSettlementHold: {")));
  const holdKeys = new Set([...holdBlock.matchAll(/^ {8}(\w+)\s*[:,]/gm)].map(m => m[1]));

  assert.equal(builders.length, 5, "5 saga builders found");
  assert.deepStrictEqual([sagaKeys.size, legKeys.size, holdKeys.size], [60, 13, 3], "pinned census sizes (update with the columns)");
  assert.deepStrictEqual([...sagaKeys].filter(k => !fillFields.has(k)), [], "saga keys without a fillFields column");
  assert.deepStrictEqual([...legKeys].filter(k => !itemFields.has(k)), [], "item-leg keys without an itemFields column");
  assert.deepStrictEqual([...holdKeys].filter(k => !holdFields.has(k)), [], "hold keys without a holdFields column");
});

// F4 (R29): value domains. Every literal saga status the proxy writes must be in the schema's status CHECK, and each persists.
test("census: every literal saga.status value of the market proxy and its LU add-on is in the fill-operation status CHECK", () => {
  const src = sagaWriterText();
  const schema = fs.readFileSync(path.join(__dirname, "../src/gameStore/shared-schema/marketEscrowSchema.js"), "utf8").replace(/\r/g, "");
  const literals = new Set([...src.matchAll(/\bsaga\.status = "([\w-]+)"/g)].map(m => m[1]));
  for (const m of src.matchAll(/^ {4}status: "([\w-]+)"/gm)) literals.add(m[1]);
  const check = schema.match(/CHECK \(status IN \(([^)]*)\)\)/)[1];
  const allowed = new Set([...check.matchAll(/'([\w-]+)'/g)].map(m => m[1]));
  assert.deepStrictEqual([...literals].sort(), ["compensating", "forward", "refused", "settled-orphan"], "pinned literal statuses");
  assert.deepStrictEqual([...literals].filter(v => !allowed.has(v)), [], "statuses the proxy writes but the CHECK refuses");
});

for (const status of ["forward", "compensating", "refused", "settled-orphan"]) {
  test(`status '${status}' saga saves and reads back equal`, () => {
    const doc = record({ ...luSaga(), status });
    assert.deepStrictEqual(save(open(), doc).pendingFill, doc.pendingFill);
  });
}

test("an unknown status is still refused (the CHECK is not open)", () => {
  assert.throws(() => save(open(), record({ ...luSaga(), status: "bogus" })), /CHECK|constraint|status/i);
});
