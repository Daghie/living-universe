// Port 261126.2 (R7f, cc61349d probe): a synthetic (stand-in) wallet leg writes its result into the typed contractSettlements wallet
// result, whose delta/balance fields are STOCK cents kinds (<= 2 decimals). The stand-in used the caller's raw amount (a fractional ISK
// charge such as 12.345) and the provider's unrounded balance. Red on 4b4f3167a: result.delta == -12.345; green: cent-rounded like the
// player-corp wallet's own roundIsk posting.
"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const standIn = require(path.join(__dirname, "..", "src", "services", "_shared", "syntheticPilotStandIn"));

const MEMBER = 2129000001;
const decimals = (n) => (String(n).split(".")[1] || "").length;

test("a fractional ISK charge and an unrounded provider balance come back cent-rounded in result.delta and data.*", async () => {
  standIn._testing.clearProviders();
  standIn._testing.setPilotDirectory({
    getPilotRecord: (id) => (id === MEMBER ? { characterID: MEMBER, characterName: "M", corporationID: 98000001, pilotSourceID: "player_corp_members" } : null),
  });
  let balance = 1000.126;
  standIn.registerProvider("player_corp_members", {
    isMember: (id) => id === MEMBER,
    getWalletBalance: () => balance,
    adjustWallet: (id, amount) => { balance += amount; return { success: true, balance, duplicate: false }; },
  });
  const result = await standIn.adjustCharacterBalance(MEMBER, -12.345, { idempotencyKey: "job:cents" }, {});
  assert.equal(result.success, true);
  for (const [label, value] of [["result.delta", result.delta], ["data.delta", result.data.delta], ["data.balance", result.data.balance],
    ["data.previousBalance", result.data.previousBalance]]) {
    assert.ok(decimals(value) <= 2, `${label} = ${value} has more than 2 decimals`);
  }
  assert.equal(result.delta, Math.round(-12.345 * 100) / 100, "delta is what the cent-rounded wallet posts");
});

test("a zero-delta leg reports a cent-rounded balance too", async () => {
  standIn._testing.clearProviders();
  standIn._testing.setPilotDirectory({
    getPilotRecord: (id) => (id === MEMBER ? { characterID: MEMBER, characterName: "M", corporationID: 98000001, pilotSourceID: "player_corp_members" } : null),
  });
  standIn.registerProvider("player_corp_members", {
    isMember: (id) => id === MEMBER, getWalletBalance: () => 55.5555, adjustWallet: () => ({ success: true, balance: 55.5555 }),
  });
  const result = await standIn.adjustCharacterBalance(MEMBER, 0, { idempotencyKey: "job:zero" }, {});
  assert.equal(result.data.balance, 55.56);
  assert.equal(result.data.previousBalance, 55.56);
});
