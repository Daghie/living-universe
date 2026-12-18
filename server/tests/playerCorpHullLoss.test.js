"use strict";

require("./helpers/testEnv")();

// A member's hull killed on grid outside a fleet op books its loss, then the
// wreck is claimed (playerCorporations/salvage/hullLoss).

const assert = require("node:assert/strict");
const test = require("node:test");

const { createHullLossBooker, wreckOf } = require("../src/_secondary/playerCorporations/salvage/hullLoss");

const MEMBER = 90000001;
const CORP = 98000001;

function setup({ wreck = true, recordLoss = () => ({ success: true }), claim = null } = {}) {
  const order = [];
  const scene = { dynamicEntities: new Map() };
  if (wreck) scene.dynamicEntities.set(5, { itemID: 5, kind: "wreck", launcherID: 9001 });
  scene.dynamicEntities.set(6, { itemID: 6, kind: "wreck", launcherID: 777 });
  const warnings = [];
  const book = createHullLossBooker({
    recordLoss: (request) => {
      order.push(["loss", request]);
      return recordLoss(request);
    },
    memberWrecks: {
      claim: (request) => {
        order.push(["claim", request.wreckID]);
        if (claim) throw claim;
      },
    },
    log: { warn: (line) => warnings.push(line) },
  });
  const loss = { scene, entityID: 9001, shipItemID: 1_000_002, characterID: MEMBER, corporationID: CORP, systemID: 30000146, key: "k1" };
  return { book, order, loss, warnings };
}

test("wreckOf finds the wreck whose launcher is the ship", () => {
  const { loss } = setup();
  assert.equal(wreckOf(loss.scene, 9001).itemID, 5);
  assert.equal(wreckOf(loss.scene, 1234), null);
  assert.equal(wreckOf(null, 9001), null);
  // A wreck with no launcher never matches a missing ship id.
  loss.scene.dynamicEntities.set(7, { itemID: 7, kind: "wreck" });
  assert.equal(wreckOf(loss.scene, 0), null);
  assert.equal(wreckOf(loss.scene, undefined), null);
});

test("a hull with a wreck books the loss of that ship with the key, then claims the wreck", () => {
  const { book, order, loss } = setup();
  assert.deepEqual(book(loss), { booked: true });
  assert.deepEqual(order, [
    ["loss", { characterID: MEMBER, corporationID: CORP, solarSystemID: 30000146, key: "k1", hullItemID: 1_000_002 }],
    ["claim", 5],
  ]);
});

test("a hull with no wreck was not killed: nothing is booked", () => {
  const { book, order, loss, warnings } = setup({ wreck: false });
  assert.deepEqual(book(loss), { booked: false, reason: "no wreck" });
  assert.deepEqual(order, []);
  assert.equal(warnings.length, 1);
});

test("a refused or throwing booking is reported, and the wreck is still claimed", () => {
  const refused = setup({ recordLoss: () => ({ success: false, errorMsg: "PLAYER_CORP_MEMBER_PODDED" }) });
  assert.deepEqual(refused.book(refused.loss), { booked: false, reason: "PLAYER_CORP_MEMBER_PODDED" });
  assert.deepEqual(refused.order.map(([what]) => what), ["loss", "claim"]);
  const thrown = setup({ recordLoss: () => { throw new Error("store broke"); } });
  assert.deepEqual(thrown.book(thrown.loss), { booked: false, reason: "store broke" });
  assert.deepEqual(thrown.order.map(([what]) => what), ["loss", "claim"]);
});

test("a claim that throws never reaches the caller", () => {
  const { book, loss, warnings } = setup({ claim: new Error("claim broke") });
  assert.deepEqual(book(loss), { booked: true });
  assert.ok(warnings.some((line) => /claim broke/.test(line)));
});

// Corp economy step 3a (2026-11-21, E10): a hull the member bought from the corp
// is the member's: its loss is no corp cost, the SRP covers it, and the payout
// repays the debt first (lib/lu/playerCorpPurchases lossOf, lib/wiring.js onMemberLost).
test("a bought hull's loss is not the corp's cost; its SRP payout goes to the debt first", async () => {
  const { lossOf } = require("../src/_secondary/playerCorporations/playerCorpPurchases");
  const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
  const { createMemberWallets } = require("../src/_secondary/playerCorporations/playerCorpWallet");
  const { createPrograms } = require("../src/_secondary/playerCorporations/playerCorpPrograms");
  const bought = { typeID: 603, name: "Merlin", source: "issued", itemID: 1_000_001, purchase: { key: "buy:kit:1", price: 4_000_000, atMs: 1 } };
  assert.deepEqual(lossOf(bought), { corpCost: false, srp: true });
  assert.deepEqual(lossOf({ ...bought, purchase: undefined }), { corpCost: true, srp: false }, "a hull from before step 3");
  // The corp's hull cost (lib/wiring.js onMemberLost) is recorded for a given hull only.
  const { hullLossCost } = require("../src/_secondary/playerCorporations/playerCorpPurchases");
  const lost = { characterID: MEMBER, lastLoss: { atMs: 777 } };
  assert.equal(hullLossCost(lost, bought, 3_000_000, 999), null, "a bought hull is no corp cost");
  assert.equal(hullLossCost(lost, { ...bought, source: "brought", purchase: undefined }, 3_000_000, 999), null, "nor one it brought");
  assert.deepEqual(hullLossCost(lost, { ...bought, purchase: undefined }, 3_000_000, 999),
    { key: `hull:${MEMBER}:777`, kind: "hull", isk: 3_000_000, sale: false });
  assert.equal(hullLossCost({ characterID: MEMBER }, { source: "corp" }, undefined, 999).key, `hull:${MEMBER}:999`);
  const rows = {};
  const repo = {
    read: (table, path) => (path in rows ? { success: true, data: JSON.parse(JSON.stringify(rows[path])) } : { success: false, data: null }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: (table, path) => { delete rows[path]; return { success: true }; },
  };
  const store = createPlayerCorpMemberStore({ repo });
  const wallets = createMemberWallets({ store, defer: () => {} });
  wallets.post({ characterID: MEMBER, key: "seed", amount: 1_000_000 });
  wallets.buy({ characterID: MEMBER, corporationID: CORP, key: "buy:kit:1", price: 4_000_000, spendable: 0, what: "Merlin kit", kind: "starter" });
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: 90000009, isNPC: false } : null);
  const corpWallet = { getBalance: () => 1e9, adjust: async () => ({ success: true }) };
  const home = { resolve: () => ({ stationID: 60003760, solarSystemID: 30000142 }) };
  const programs = createPrograms({ store, corpWallet, getCorporationRecord, home, wallets, hullValue: () => 3_000_000, hullClassOf: () => null });
  assert.equal(programs.setSrp({ corporationID: CORP, requestedByCharacterID: 90000009, enabled: true }).success, true);
  const member = { corporationID: CORP, characterID: MEMBER, lossCount: 1 };
  const filed = programs.fileClaim({ member, hull: bought, cause: "op", key: "loss:1" });
  const amount = filed.data.claim.amount;
  assert.ok(amount > 0);
  await programs.runPayouts(CORP);
  const wallet = store.getWallet(MEMBER);
  assert.equal(wallet.debt.owed, Math.max(0, 4_000_000 - amount), "the payout repaid the debt");
  assert.equal(wallet.balance, 1_000_000 + Math.max(0, amount - 4_000_000), "the balance held is untouched");
  assert.equal(wallet.debt.pending.at(-1).kind, "repay");
});
