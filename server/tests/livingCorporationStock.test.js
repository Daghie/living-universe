"use strict";

// Who owns the ships.
//
// The case that matters most in this file is the one asserting a corporation can
// say NO. Everything else here is bookkeeping around that sentence: a pilot owns
// nothing, draws a hull from its employer, and can be refused -- which before
// this ledger was not a thing the world could express, because a loss
// incremented a counter and a hull appeared.
//
// These run in the fast lane. The ledger takes an injected repository, so none
// of this needs a world, a scene, or the NPC engine.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  RECEIPT_KIND,
  REFUSAL,
  createCorporationStockLedger,
} = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingCorporationStock",
));

const CALDARI_NAVY = 1000035;
const CONDOR = 583;
const CROW = 11176;
const T0 = 1_700_000_000_000;

// An in-memory stand-in for the gameStore repository, addressed by path exactly
// as the real one is. Keeps the fast lane out of SQLite without letting the
// ledger cheat: it still has to build valid paths.
function createScratchRepo() {
  const rows = new Map();
  function segments(pathArg) {
    return String(pathArg || "").split("/").filter(Boolean);
  }
  return {
    writes: 0,
    flushes: 0,
    failFlush: false,
    ensureTable() {
      return { success: true };
    },
    read(_table, pathArg) {
      const keys = segments(pathArg);
      const exact = rows.get(keys.join("/"));
      if (exact !== undefined) return { success: true, data: exact };
      // A read of a parent path returns the tree beneath it, which is what the
      // real store does and what listStock and the receipt ring rely on.
      const prefix = keys.join("/") + "/";
      const tree = {};
      let found = false;
      for (const [key, value] of rows) {
        if (!key.startsWith(prefix)) continue;
        found = true;
        const rest = key.slice(prefix.length).split("/");
        let cursor = tree;
        for (let index = 0; index < rest.length - 1; index += 1) {
          cursor[rest[index]] = cursor[rest[index]] || {};
          cursor = cursor[rest[index]];
        }
        cursor[rest[rest.length - 1]] = value;
      }
      return found ? { success: true, data: tree } : { success: false };
    },
    write(_table, pathArg, value) {
      this.writes += 1;
      rows.set(segments(pathArg).join("/"), value);
      return { success: true };
    },
    remove(_table, pathArg) {
      const key = segments(pathArg).join("/");
      rows.delete(key);
      for (const existing of [...rows.keys()]) {
        if (existing.startsWith(`${key}/`)) rows.delete(existing);
      }
      return { success: true };
    },
    flushTableSync() {
      this.flushes += 1;
      return this.failFlush
        ? { success: false, errorMsg: "fixture flush refused" }
        : { success: true };
    },
  };
}

function makeLedger(options = {}) {
  return createCorporationStockLedger({
    repo: createScratchRepo(),
    now: () => T0,
    logger: { warn() {}, info() {} },
    ...options,
  });
}

function stockOne(ledger, extra = {}) {
  return ledger.credit({
    corporationID: CALDARI_NAVY,
    shipTypeID: CONDOR,
    hullName: "Condor",
    quantity: 1,
    authority: "test",
    reason: "seeded",
    ...extra,
  });
}

test("a deferred replay fences the stock table once instead of once per operation", () => {
  const repo = createScratchRepo();
  let flushes = 0;
  repo.flushTableSync = () => { flushes += 1; return { success: true }; };
  const ledger = makeLedger({ repo });
  const credit = n => ledger.deployments.credit({ corporationID: 42, stationID: 10, token: `supply-${n}`,
    items: [{ typeID: 1, quantity: 1 }], nowMs: T0 });

  credit(0);
  assert.equal(flushes, 1, "an ordinary operation still fences on its own");
  flushes = 0;
  ledger.deferFences(() => { for (let n = 1; n <= 20; n += 1) credit(n); });
  assert.equal(flushes, 1, "twenty operations share one fence at the end");

  flushes = 0;
  assert.throws(() => ledger.deferFences(() => { credit(21); throw new Error("mid-replay"); }), /mid-replay/);
  assert.equal(flushes, 1, "what committed before a throw is still fenced");
  flushes = 0;
  credit(22);
  assert.equal(flushes, 1, "outside the scope fencing is per operation again");
});

test("returned flush failures propagate from both ordinary custody and the final bulk fence", () => {
  const repo = createScratchRepo();
  const ledger = makeLedger({ repo });
  const credit = n => ledger.deployments.credit({ corporationID: 42, stationID: 10, token: `fence-${n}`,
    items: [{ typeID: 1, quantity: 1 }], nowMs: T0 });
  repo.failFlush = true;
  assert.throws(() => credit(0), /fixture flush refused/);
  repo.failFlush = false;
  credit(0);
  assert.equal(ledger.deployments.get(42).bases[10][1], 1, "retry acknowledges the same finite credit");
  repo.failFlush = true;
  const before = repo.flushes;
  assert.throws(() => ledger.deferFences(() => { credit(1); credit(2); }), /fixture flush refused/);
  assert.equal(repo.flushes - before, 1, "the failed bulk fence still flushes only once");
  repo.failFlush = false;
  const failed = repo.flushes;
  ledger.deferFences(() => {});
  assert.equal(repo.flushes - failed, 1, "a retry must fence even when every prior operation is already cached");
  credit(1); credit(2);
  assert.equal(ledger.deployments.get(42).bases[10][1], 3, "bulk retry adds no duplicate cargo");
});

// ---------------------------------------------------------------------------
// The corporation can say no
// ---------------------------------------------------------------------------

test("a corporation that has never held a hull refuses to issue one", () => {
  const ledger = makeLedger();
  const result = ledger.draw({ corporationID: CALDARI_NAVY, shipTypeID: CONDOR });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, REFUSAL.NOT_HELD);
});

test("a corporation that is out of a hull refuses to issue one", () => {
  const ledger = makeLedger();
  stockOne(ledger);
  assert.equal(ledger.draw({ corporationID: CALDARI_NAVY, shipTypeID: CONDOR }).success, true);

  const second = ledger.draw({ corporationID: CALDARI_NAVY, shipTypeID: CONDOR });
  assert.equal(second.success, false);
  assert.equal(second.errorMsg, REFUSAL.EMPTY);
});

test("a pilot cannot be issued a hull it has not earned", () => {
  const ledger = makeLedger();
  ledger.credit({
    corporationID: CALDARI_NAVY,
    shipTypeID: CROW,
    hullName: "Crow",
    skillTier: "specialist",
    quantity: 5,
    authority: "test",
    reason: "seeded",
  });

  const green = ledger.draw({
    corporationID: CALDARI_NAVY,
    shipTypeID: CROW,
    pilotSkillTier: "entry",
  });
  assert.equal(green.success, false);
  assert.equal(green.errorMsg, REFUSAL.TIER_TOO_LOW);
  // Refusing must not have cost the corporation a hull.
  assert.equal(ledger.getStock(CALDARI_NAVY, CROW).onHand, 5);

  assert.equal(
    ledger.draw({
      corporationID: CALDARI_NAVY,
      shipTypeID: CROW,
      pilotSkillTier: "specialist",
    }).success,
    true,
  );
});

test("a hull that declares no tier is drawable by anybody", () => {
  // This is what all 240 doctrines authored before the skillTier axis existed
  // say about themselves, so it is the case that must not regress.
  const ledger = makeLedger();
  stockOne(ledger);
  assert.equal(
    ledger.draw({ corporationID: CALDARI_NAVY, shipTypeID: CONDOR, pilotSkillTier: "" }).success,
    true,
  );
});

// ---------------------------------------------------------------------------
// A loss is not a return
// ---------------------------------------------------------------------------

test("a returned hull can be issued again and a lost one cannot", () => {
  const ledger = makeLedger();
  stockOne(ledger, { quantity: 2 });

  ledger.draw({ corporationID: CALDARI_NAVY, shipTypeID: CONDOR, actorID: "living_actor_0001" });
  ledger.draw({ corporationID: CALDARI_NAVY, shipTypeID: CONDOR, actorID: "living_actor_0002" });
  assert.deepEqual(
    { onHand: 0, issued: 2 },
    {
      onHand: ledger.getStock(CALDARI_NAVY, CONDOR).onHand,
      issued: ledger.getStock(CALDARI_NAVY, CONDOR).issued,
    },
  );

  ledger.returnHull({ corporationID: CALDARI_NAVY, shipTypeID: CONDOR, actorID: "living_actor_0001" });
  ledger.debitLoss({ corporationID: CALDARI_NAVY, shipTypeID: CONDOR, actorID: "living_actor_0002" });

  const row = ledger.getStock(CALDARI_NAVY, CONDOR);
  // The returned hull is back on the shelf; the destroyed one is gone for good.
  // That difference is what lets a corporation run out.
  assert.equal(row.onHand, 1);
  assert.equal(row.issued, 0);
  assert.equal(row.lost, 1);
});

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

test("every hull movement is receipted with an authority and a reason", () => {
  const ledger = makeLedger();
  stockOne(ledger, { authority: "living-universe-genesis", reason: "world genesis" });
  ledger.draw({
    corporationID: CALDARI_NAVY,
    shipTypeID: CONDOR,
    actorID: "living_actor_0001",
    authority: "living-universe",
    reason: "hull issued to pilot",
  });
  ledger.debitLoss({ corporationID: CALDARI_NAVY, shipTypeID: CONDOR, actorID: "living_actor_0001" });

  const receipts = ledger.listReceipts(10);
  assert.equal(receipts.length, 3);
  for (const receipt of receipts) {
    assert.ok(receipt.authority, "a receipt must name the authority that moved the hull");
    assert.ok(receipt.reason, "a receipt must say why");
    assert.ok(receipt.receiptID.startsWith("LCS-"));
  }
  // Newest first, because the question after a shortage is what happened last.
  assert.deepEqual(
    receipts.map((entry) => entry.kind),
    [RECEIPT_KIND.LOSS, RECEIPT_KIND.DRAW, RECEIPT_KIND.PRODUCTION],
  );
});

test("stable operation IDs replay stock, draw and return without moving a hull twice", () => {
  const ledger = makeLedger();
  const credit = {
    corporationID: CALDARI_NAVY,
    shipTypeID: CONDOR,
    hullName: "Condor",
    expectAtLeast: 1,
    kind: RECEIPT_KIND.GENESIS,
    operationID: "research-stock-1",
  };
  assert.equal(ledger.credit(credit).data.granted, 1);
  assert.equal(ledger.credit(credit).replayed, true);
  const draw = {
    corporationID: CALDARI_NAVY,
    shipTypeID: CONDOR,
    actorID: "research-actor-1",
    operationID: "research-draw-1",
  };
  assert.equal(ledger.draw(draw).success, true);
  assert.equal(ledger.draw(draw).replayed, true);
  assert.deepEqual(
    { onHand: ledger.getStock(CALDARI_NAVY, CONDOR).onHand,
      issued: ledger.getStock(CALDARI_NAVY, CONDOR).issued },
    { onHand: 0, issued: 1 },
  );
  const returned = { ...draw, operationID: "research-return-1" };
  assert.equal(ledger.returnHull(returned).success, true);
  assert.equal(ledger.returnHull(returned).replayed, true);
  assert.deepEqual(
    { onHand: ledger.getStock(CALDARI_NAVY, CONDOR).onHand,
      issued: ledger.getStock(CALDARI_NAVY, CONDOR).issued },
    { onHand: 1, issued: 0 },
  );
});

test("an operation ID cannot be replayed for another actor or movement", () => {
  const ledger = makeLedger();
  stockOne(ledger);
  ledger.draw({
    corporationID: CALDARI_NAVY,
    shipTypeID: CONDOR,
    actorID: "research-actor-1",
    operationID: "bound-operation",
  });
  assert.equal(ledger.draw({
    corporationID: CALDARI_NAVY,
    shipTypeID: CONDOR,
    actorID: "research-actor-2",
    operationID: "bound-operation",
  }).errorMsg, "STOCK_OPERATION_CONFLICT");
  assert.equal(ledger.returnHull({
    corporationID: CALDARI_NAVY,
    shipTypeID: CONDOR,
    actorID: "research-actor-1",
    operationID: "bound-operation",
  }).errorMsg, "STOCK_OPERATION_CONFLICT");
});

test("a refused draw writes no receipt, because nothing moved", () => {
  const ledger = makeLedger();
  stockOne(ledger);
  ledger.draw({ corporationID: CALDARI_NAVY, shipTypeID: CONDOR });
  const before = ledger.listReceipts(50).length;

  ledger.draw({ corporationID: CALDARI_NAVY, shipTypeID: CONDOR });
  assert.equal(ledger.listReceipts(50).length, before);
});

test("the receipt ring is bounded", () => {
  const ledger = makeLedger({ maxReceiptRows: 100 });
  for (let index = 0; index < 140; index += 1) {
    stockOne(ledger);
  }
  assert.equal(ledger.listReceipts(1000).length, 100);
});

// ---------------------------------------------------------------------------
// Genesis is idempotent
// ---------------------------------------------------------------------------

test("stocking a world twice grants the hulls once", () => {
  const ledger = makeLedger();
  const first = ledger.credit({
    corporationID: CALDARI_NAVY,
    shipTypeID: CONDOR,
    hullName: "Condor",
    expectAtLeast: 6,
    kind: RECEIPT_KIND.GENESIS,
    authority: "living-universe-genesis",
    reason: "genesis",
  });
  assert.equal(first.data.granted, 6);

  const second = ledger.credit({
    corporationID: CALDARI_NAVY,
    shipTypeID: CONDOR,
    expectAtLeast: 6,
    kind: RECEIPT_KIND.GENESIS,
    authority: "living-universe-genesis",
    reason: "genesis",
  });
  assert.equal(second.data.granted, 0);
  assert.equal(ledger.getStock(CALDARI_NAVY, CONDOR).onHand, 6);
  // A second genesis pass that granted nothing must not look like a production
  // run in the receipts.
  assert.equal(ledger.listReceipts(50).length, 1);
});

test("the genesis marker must cross its durable fence before success", () => {
  const repo = createScratchRepo();
  const ledger = makeLedger({ repo });
  repo.failFlush = true;
  assert.throws(() => ledger.markGenesisComplete(T0), /fixture flush refused/);
  repo.failFlush = false;
  assert.equal(ledger.markGenesisComplete(T0 + 1), true);
  assert.equal(repo.flushes, 2);
  assert.equal(ledger.isGenesisComplete(), true);
  assert.equal(ledger.markGenesisComplete(T0 + 60_000), true);
  assert.equal(repo.read("livingCorporationStock", "/meta/genesisAtMs").data, T0);
});

test("a deficit records that the ledger's refusal was overridden", () => {
  const ledger = makeLedger();
  const result = ledger.recordDeficit({
    corporationID: CALDARI_NAVY,
    shipTypeID: CONDOR,
    hullName: "Condor",
    actorID: "living_actor_0001",
    reason: "no hull in stock and no fallback fit available",
  });
  assert.equal(result.success, true);
  assert.equal(ledger.getSummary().deficits, 1);
  assert.equal(ledger.listReceipts(5)[0].kind, RECEIPT_KIND.DEFICIT);
});

test("the summary counts what an operator would ask about a shortage", () => {
  const ledger = makeLedger();
  stockOne(ledger, { quantity: 3 });
  ledger.credit({
    corporationID: CALDARI_NAVY,
    shipTypeID: CROW,
    hullName: "Crow",
    quantity: 1,
    authority: "test",
    reason: "seeded",
  });
  ledger.draw({ corporationID: CALDARI_NAVY, shipTypeID: CROW });

  const summary = ledger.getSummary();
  assert.equal(summary.corporations, 1);
  assert.equal(summary.stockRows, 2);
  assert.equal(summary.onHand, 3);
  assert.equal(summary.issued, 1);
  assert.equal(summary.emptyRows, 1);
});

test("clear() drops the 12109 blueprint marker too, so a cleared world re-grants it", () => {
  const repo = createScratchRepo();
  const ledger = makeLedger({ repo });
  repo.write("livingCorporationStock", "/factionStartingDeepCoreBpoByID/500003", {
    contract: "faction-starting-deepcore-bpo/2", factionID: 500003, corporationID: 1000138,
    stationID: 60012571, blueprintTypeID: 12109, quantity: 1, mode: "creation", atMs: T0,
  });
  assert.equal(ledger.factionResources.getStartingDeepCoreBpo(500003)?.blueprintTypeID, 12109,
    "the marker is where the next boot reads it");
  ledger.clear();
  assert.equal(ledger.factionResources.getStartingDeepCoreBpo(500003), null,
    "a cleared stock table must not carry the 12109 marker into the next boot");
});
