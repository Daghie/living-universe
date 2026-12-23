"use strict";

// 102: a corp that has run for months. LP receipts are kept for ever; an LP credit, a balance read or a receipt lookup
// must not copy or compare all of them. RED on the code before this change: the whole table was cloned and written back as one root write.
// The mutation detector walks the whole table on every read, so it is off here, as in the product.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true, mutationDetector: false });

const test = require("node:test");
const assert = require("node:assert/strict");

// The exchange only asks that the station exists; the quiet lane loads no stations. Set before the wallet module binds it.
const worldData = require("../src/space/worldData");
worldData.getStationByID = (stationID) => ({ stationID });
const lp = require("../src/services/corporation/lpWalletState");
const { CONCORD_LP_ISSUER, concordLpRates } = require("../src/services/corporation/concordLpRates");
const db = require("../src/modApi").gameStore;

const TABLE = "lpWallets";
const ISSUER = 1000125;
let next = 0;
const ids = () => { next += 1; return { member: 2129400000 + next, corp: 98400000 + next }; };
const plain = (value) => JSON.parse(JSON.stringify(value));
const persisted = () => db.readPersisted(TABLE, "/").data;
async function saved() {
  assert.equal(db.flushTableSync(TABLE).success, true);
  await db.waitForTableFlush(TABLE);
}

test("precondition: the detector is off", () => {
  assert.equal(process.env.EVEJS_GAMESTORE_MUTATION_DETECTOR, "0");
});

test("a fresh table: the first credits are saved and read back after a restart", async () => {
  assert.equal(db.write(TABLE, "/", {}).success, true);
  await saved();
  const { member, corp } = ids();
  assert.equal(lp.adjustCorporationWalletLPBalance(corp, ISSUER, 58, { idempotencyKey: `pcs:${member}:1:lp:corp` }).success, true);
  assert.equal(lp.adjustCharacterWalletLPBalanceDurable(member, ISSUER, 526, { idempotencyKey: `pcs:${member}:1:lp` }).success, true);
  await saved();
  const disk = persisted();
  assert.equal(disk.corporationWallets[corp][ISSUER], 58);
  assert.equal(disk.characterWallets[member][ISSUER], 526);
  assert.equal(disk.operationReceipts[`pcs:${member}:1:lp`].result.data.delta, 526);
  assert.equal(disk.operationReceipts[`pcs:${member}:1:lp:corp`].result.data.amount, 58);
  assert.equal(typeof disk._meta.lastUpdatedAt, "string");
});

test("a credit, a balance read, a receipt lookup and their saves never walk another receipt", async () => {
  const { member, corp } = ids();
  for (let index = 0; index < 50; index += 1) {
    lp.adjustCorporationWalletLPBalance(corp, ISSUER, 1, { idempotencyKey: `old:${index}` });
  }
  await saved();
  // A receipt that counts every time something reads its contents (a clone, a compare, a save).
  let walks = 0;
  const live = db.read(TABLE, "/").data;
  live.operationReceipts["sentinel:walk"] = Object.defineProperty({ fingerprint: "x", createdAt: "" }, "result",
    { enumerable: true, configurable: true, get() { walks += 1; return { data: {} }; } });
  try {
    assert.equal(lp.adjustCorporationWalletLPBalance(corp, ISSUER, 58, { idempotencyKey: "walk:corp" }).success, true);
    assert.equal(lp.adjustCharacterWalletLPBalanceDurable(member, ISSUER, 526, { idempotencyKey: "walk:member" }).success, true);
    assert.equal(lp.getCharacterWalletLPBalance(member, ISSUER), 526);
    assert.equal(lp.getCorporationWalletLPBalance(corp, ISSUER), 108);
    assert.equal(lp.getCharacterWalletLPBalances(member).length, 1);
    assert.equal(lp.getOperationReceipt("walk:member").result.data.delta, 526);
    assert.ok(lp.listOperationReceiptKeys().includes("old:49"));
    await saved();
    assert.equal(walks, 0);
  } finally { delete live.operationReceipts["sentinel:walk"]; }
});

test("what is saved is what is held: other receipts stay, a wallet spent to zero leaves its row", async () => {
  const { member, corp } = ids();
  lp.adjustCorporationWalletLPBalance(corp, ISSUER, 100, { idempotencyKey: "foreign:mission:1" });
  lp.adjustCharacterWalletLPBalance(member, ISSUER, 40, { idempotencyKey: `pcs:${member}:1:lp` });
  await saved();
  assert.equal(lp.adjustCharacterWalletLPBalance(member, ISSUER, -40).success, true);
  await saved();
  const disk = persisted();
  assert.equal(Object.prototype.hasOwnProperty.call(disk.characterWallets || {}, String(member)), false);
  assert.ok(disk.operationReceipts["foreign:mission:1"]);
  assert.ok(disk.operationReceipts[`pcs:${member}:1:lp`]);
  assert.deepEqual(plain(disk), plain(db.read(TABLE, "/").data));
});

test("a replay is answered from its receipt and a reused key is refused; neither credits again", async () => {
  const { member } = ids();
  const credit = (amount) => lp.adjustCharacterWalletLPBalance(member, ISSUER, amount, { idempotencyKey: `pcs:${member}:1:lp` });
  assert.equal(credit(526).success, true);
  await saved();
  assert.equal(credit(526).duplicate, true);
  assert.equal(credit(584).errorMsg, "IDEMPOTENCY_KEY_REUSED");
  assert.equal(lp.getCharacterWalletLPBalance(member, ISSUER), 526);
});

test("a key with a slash is one receipt, not a path", async () => {
  const { member } = ids();
  const key = `nodegraph:a/b:${member}`;
  const credit = () => lp.adjustCharacterWalletLPBalance(member, ISSUER, 7, { idempotencyKey: key });
  assert.equal(credit().success, true);
  assert.equal(credit().duplicate, true);
  assert.equal(lp.getCharacterWalletLPBalance(member, ISSUER), 7);
  assert.ok(lp.listOperationReceiptKeys().includes(key));
  await saved();
  assert.equal(persisted().operationReceipts[key].result.data.delta, 7);
});

test("the CONCORD exchange writes its one wallet", async () => {
  const { member } = ids();
  const target = 1000002;
  assert.ok(concordLpRates.get(target) > 0, "precondition");
  lp.adjustCharacterWalletLPBalance(member, CONCORD_LP_ISSUER, 100);
  const result = lp.exchangeConcordLp({ characterID: member, stationID: 60003760 }, target, 80);
  assert.equal(result.success, true, result.errorMsg);
  await saved();
  assert.deepEqual(plain(persisted().characterWallets[member]), { [target]: 80 });
});

// Every store write or remove below one path is refused, by answer or by throw, while fn runs.
function refusing(prefix, mode, fn) {
  const real = { write: db.write, remove: db.remove };
  let hits = 0;
  for (const name of ["write", "remove"]) {
    db[name] = (table, at, ...rest) => {
      if (table !== TABLE || !String(at).startsWith(prefix)) return real[name](table, at, ...rest);
      hits += 1;
      if (mode === "throw") throw new Error("PERSISTENCE_OWNER_STALE");
      return { success: false, errorMsg: "WRITE_ERROR" };
    };
  }
  try { const result = fn(); assert.ok(hits > 0, "precondition: the write was refused"); return result; }
  finally { Object.assign(db, real); }
}

for (const mode of ["answer", "throw"]) {
  test(`a refused wallet write (${mode}) is a failure: nothing paid, no receipt, the retry pays once`, () => {
    const { member } = ids();
    for (const [key, start] of [[`pcs:${member}:lp`, 0], [`nodegraph:a/b:${member}`, 526]]) {
      const credit = () => lp.adjustCharacterWalletLPBalance(member, ISSUER, 526, { idempotencyKey: key });
      assert.equal(refusing("/characterWallets", mode, credit).success, false);
      assert.equal(lp.getCharacterWalletLPBalance(member, ISSUER), start);
      assert.equal(lp.listOperationReceiptKeys().includes(key), false);
      assert.equal(credit().duplicate, undefined);
      assert.equal(credit().duplicate, true);
      assert.equal(lp.getCharacterWalletLPBalance(member, ISSUER), start + 526);
    }
  });

  test(`a refused wallet write (${mode}) on a keyed debit charges nothing and the retry charges once`, () => {
    const { member } = ids();
    lp.adjustCharacterWalletLPBalance(member, ISSUER, 100);
    // Part of the balance is a write of the wallet row, all of it a removal.
    for (const [amount, left] of [[40, 60], [60, 0]]) {
      const key = `store:${member}:${amount}`;
      const debit = () => lp.adjustCharacterWalletLPBalance(member, ISSUER, -amount, { idempotencyKey: key });
      assert.equal(refusing("/characterWallets", mode, debit).success, false);
      assert.equal(lp.getCharacterWalletLPBalance(member, ISSUER), left + amount);
      assert.equal(lp.getOperationReceipt(key), null);
      assert.equal(debit().success, true);
      assert.equal(debit().duplicate, true);
      assert.equal(lp.getCharacterWalletLPBalance(member, ISSUER), left);
    }
  });

  test(`a refused receipt write (${mode}) pays nothing and leaves no receipt`, () => {
    const { member } = ids();
    for (const [key, start] of [[`pcs:${member}:lp`, 0], [`nodegraph:a/b:${member}`, 526]]) {
      const credit = () => lp.adjustCharacterWalletLPBalance(member, ISSUER, 526, { idempotencyKey: key });
      assert.equal(refusing("/operationReceipts", mode, credit).success, false);
      assert.equal(lp.getCharacterWalletLPBalance(member, ISSUER), start);
      assert.equal(lp.listOperationReceiptKeys().includes(key), false);
      assert.equal(credit().success, true);
      assert.equal(lp.getCharacterWalletLPBalance(member, ISSUER), start + 526);
    }
  });
}

test("a credit leaves the wallet's other issuer as it was", () => {
  const { member } = ids();
  lp.adjustCharacterWalletLPBalance(member, ISSUER, 40);
  lp.adjustCharacterWalletLPBalance(member, ISSUER + 1, 7);
  assert.equal(lp.getCharacterWalletLPBalance(member, ISSUER), 40);
  assert.equal(lp.getCharacterWalletLPBalance(member, ISSUER + 1), 7);
});
