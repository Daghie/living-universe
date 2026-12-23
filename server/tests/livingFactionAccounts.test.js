"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const accounts = require("../src/space/npc/ambientTraffic/livingFactionAccounts");
const { EMPLOYERS, EMPIRES, forSpecialty } = require("../src/services/corporation/empireEmployers");

test("a fresh economy funds each faction once and records the opening funding", () => {
  const state = { corporations: {} };
  for (const employer of EMPLOYERS) accounts.ensureAccount(state, employer.corporationID, 1000, 1);
  assert.equal(accounts.listAccounts(state).length, 4);
  for (const empire of EMPIRES) {
    const miner = accounts.accountFor(state, forSpecialty(empire.factionID, "mining").corporationID);
    const industry = accounts.accountFor(state, forSpecialty(empire.factionID, "industry").corporationID);
    assert.equal(miner, industry);
    assert.equal(miner.cashISK, 1000); assert.equal(miner.fundingEvents.length, 1);
    miner.cashISK -= 500;
    assert.equal(industry.cashISK, 500);
  }
});

test("a non-empire issuer going first does not suppress a fresh faction's opening allocation", () => {
  const state = { corporations: {} };
  assert.equal(accounts.ensureAccount(state, 42, 500, 1), null);
  state.corporations[42] = { corporationID: 42, cashISK: 500 };
  const account = accounts.ensureAccount(state, EMPLOYERS[0].corporationID, 1000, 2);
  assert.equal(account.cashISK, 1000);
  assert.equal(accounts.accountFor(state, 42).cashISK, 500);
});

test("existing specialty balances and escrow pool once without fresh capital", () => {
  const [a, b] = EMPLOYERS;
  const state = { corporations: {
    [a.corporationID]: { corporationID: a.corporationID, cashISK: 12, escrowISK: 3 },
    [b.corporationID]: { corporationID: b.corporationID, cashISK: 4, escrowISK: 5 },
    42: { corporationID: 42, cashISK: 99 },
  } };
  accounts.ensureAccount(state, a.corporationID, 1000, 1);
  const restored = JSON.parse(JSON.stringify(state));
  const pooled = accounts.ensureAccount(restored, b.corporationID, 1000, 2);
  assert.equal(pooled.cashISK, 16); assert.equal(pooled.escrowISK, 8);
  assert.equal(accounts.accountFor(restored, a.corporationID), pooled);
  assert.equal(accounts.accountFor(restored, 42).cashISK, 99);
  assert.equal(accounts.listAccounts(restored).reduce((n, a) => n + a.cashISK, 0), 115);
});

test("changed employer IDs do not grant capital to an existing economy", () => {
  const state = { corporations: { 42: { corporationID: 42, cashISK: 0 } } };
  const account = accounts.ensureAccount(state, EMPLOYERS[0].corporationID, 1000, 1);
  assert.equal(account.cashISK, 0);
  accounts.recordFunding(account, 20, 2, "replacement procurement shortfall");
  assert.deepEqual(account.fundingEvents, [{ kind: "subsidy", amountISK: 20, atMs: 2, reason: "replacement procurement shortfall" }]);
});

test("101 FA-5: the legacy starting capital never overwrites a larger merged balance", () => {
  const [a, b] = EMPLOYERS;
  const state = { factionInitialFundingAllowed: true, corporations: {
    [a.corporationID]: { corporationID: a.corporationID, cashISK: 700, escrowISK: 3 },
    [b.corporationID]: { corporationID: b.corporationID, cashISK: 600 },
  } };
  const account = accounts.ensureAccount(state, a.corporationID, 1000, 1);
  assert.equal(account.cashISK, 1300); assert.equal(account.escrowISK, 3);
  assert.equal(account.ledger.sinks.loss || 0, 0, "nothing lost");
  assert.equal(account.ledger.sources.startingGrant, 0, "nothing made");
  const small = { factionInitialFundingAllowed: true,
    corporations: { [a.corporationID]: { corporationID: a.corporationID, cashISK: 400 } } };
  const toppedUp = accounts.ensureAccount(small, a.corporationID, 1000, 1);
  assert.equal(toppedUp.cashISK, 1000, "a smaller balance still gets the starting capital");
  assert.equal(toppedUp.ledger.sources.startingGrant, 60000);
});
