"use strict";

// Supply missions: the delivered goods reach the FACTION's station stock even when the row names an ordinary NPC
// agent corporation (the test lever's rows, and any agent that is not an LU employer). Before: the pilot was paid and
// the settlement logged "delivery stock credit failed ... FACTION_IDENTITY_REQUIRED", the goods never arrived.
// Real faction stock ledger (in-memory store), real economy port; no world, no reference data.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const treasury = require("../src/_secondary/factionMarkets/treasury");
const { createEconomyPort } = require("../src/_secondary/luMissions/economyPort");
const { createStockCredit, resolveCreditCorporation } = require("../src/_secondary/luMissions/stockCredit");

const EMPLOYER = owners.EMPLOYERS.find((row) => !row.pirate);
const FACTION = EMPLOYER.factionID;
const NPC_AGENT_CORP = 1000009; // an ordinary NPC corporation: not an LU employer
const STATION = 60003925;
const TRITANIUM = 34;

function ledgerWith(authorize = () => true) {
  const cache = new Map();
  const pool = createFactionResources({
    read: (id) => {
      if (cache.has(id)) return structuredClone(cache.get(id));
      const children = [...cache].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { cache.set(id, structuredClone(value)); return true; },
    remove: (id) => cache.delete(id), flush: () => {}, authorize });
  return pool;
}

function port(pool, { creditStock = createStockCredit({ ledger: () => ({ factionResources: pool }), owners }) } = {}) {
  const account = { factionID: FACTION, cashISK: 1e9, escrowISK: 0 };
  treasury.ensureLedger(account, 1);
  const economy = createEconomyPort({ accounts: () => [account], accountFor: () => null, creditStock, commit: () => {},
    nowMs: () => 1000 });
  return { account, economy };
}

const row = (overrides = {}) => ({ key: "7:3008416:1", kind: "shortageDelivery", characterID: 7, agentID: 3008416,
  missionSequence: 1, factionID: FACTION, corporationID: NPC_AGENT_CORP, stationID: STATION, typeID: TRITANIUM, quantity: 1000,
  boardKey: `${FACTION}:${STATION}:${TRITANIUM}`, rewardCents: 575000, bonusCents: 57500, bonusMinutes: 60, offeredAtMs: 1000,
  ...overrides });

test("RED the old wiring: a credit named by an NPC agent corporation is refused (FACTION_IDENTITY_REQUIRED)", () => {
  const pool = ledgerWith();
  assert.equal(owners.getEmployer(NPC_AGENT_CORP), null, "the fixture corporation is not an employer");
  assert.throws(() => pool.credit({ corporationID: NPC_AGENT_CORP, stationID: STATION, token: "lu-mission:old",
    items: [{ typeID: TRITANIUM, quantity: 5 }], authority: "lu-mission-delivery", nowMs: 1000 }), /FACTION_IDENTITY_REQUIRED/);
  assert.equal(pool.available(FACTION, TRITANIUM, STATION), 0);
});

test("a completed supply mission raises the faction's station stock by the delivered quantity; money is conserved", () => {
  const pool = ledgerWith();
  const { account, economy } = port(pool);
  const cashBefore = account.cashISK;
  assert.equal(economy.reserve(row()).success, true);
  assert.equal(pool.available(FACTION, TRITANIUM, STATION), 0);
  const result = economy.settle("7:3008416:1", { paidCents: 575000 + 57500, at: 2000 });
  assert.equal(result.stockError, null, `no credit failure (${result.stockError})`);
  assert.equal(pool.available(FACTION, TRITANIUM, STATION), 1000, "the delivered 1,000 are in the faction's stock at the station");
  assert.equal(pool.available(FACTION, TRITANIUM), 1000);
  // Money: the faction paid the pilot's gross amount, escrow is empty, nothing else moved.
  assert.equal(account.escrowISK, 0);
  assert.equal(Math.round((cashBefore - account.cashISK) * 100), 575000 + 57500, "cash fell by exactly what the pilot was paid");
  assert.equal(treasury.balance(account).balanced, true);
});

test("an unearned bonus returns to cash and the stock is still credited; a replay credits nothing twice", () => {
  const pool = ledgerWith();
  const { account, economy } = port(pool);
  const cashBefore = account.cashISK;
  economy.reserve(row());
  const first = economy.settle("7:3008416:1", { paidCents: 575000, at: 2000 });
  assert.equal(first.stockError, null);
  assert.equal(Math.round((cashBefore - account.cashISK) * 100), 575000, "only the reward was paid");
  assert.equal(economy.settle("7:3008416:1", { paidCents: 575000, at: 2000 }).replayed, true);
  assert.equal(pool.available(FACTION, TRITANIUM, STATION), 1000, "credited once");
});

test("a row naming an employer keeps crediting that employer; a station no employer of the faction holds is refused", () => {
  const pool = ledgerWith();
  const direct = createStockCredit({ ledger: () => ({ factionResources: pool }), owners });
  direct({ corporationID: EMPLOYER.corporationID, factionID: FACTION, stationID: STATION, typeID: TRITANIUM, quantity: 3, token: "lu-mission:a", nowMs: 1 });
  assert.equal(pool.available(FACTION, TRITANIUM, STATION), 3);
  const closed = ledgerWith(() => false);
  const refuse = createStockCredit({ ledger: () => ({ factionResources: closed }), owners });
  assert.throws(() => refuse({ corporationID: NPC_AGENT_CORP, factionID: FACTION, stationID: STATION, typeID: TRITANIUM, quantity: 3,
    token: "lu-mission:b", nowMs: 1 }), /FACTION_BASE_UNAUTHORIZED/);
  assert.equal(closed.available(FACTION, TRITANIUM, STATION), 0);
});

test("resolveCreditCorporation: named employer wins; else the faction's first authorised non-pirate employer; never another faction's or a pirate's", () => {
  const getEmployer = owners.getEmployer;
  const calls = [];
  const pick = (extra) => resolveCreditCorporation({ corporationID: NPC_AGENT_CORP, factionID: FACTION, stationID: STATION, getEmployer,
    employers: owners.EMPLOYERS, canCreditAt: (corp) => { calls.push(corp); return true; }, ...extra });
  const chosen = pick();
  const employer = owners.getEmployer(chosen);
  assert.ok(employer && !employer.pirate && employer.factionID === FACTION);
  assert.equal(resolveCreditCorporation({ corporationID: EMPLOYER.corporationID, factionID: 999, stationID: STATION, getEmployer,
    employers: owners.EMPLOYERS, canCreditAt: () => false }), EMPLOYER.corporationID, "an employer row needs no search");
  assert.equal(pick({ factionID: 0 }), null);
  assert.equal(pick({ canCreditAt: () => false }), null);
  const onlyOther = owners.EMPLOYERS.filter((row) => !row.pirate && row.factionID !== FACTION);
  assert.equal(pick({ employers: onlyOther }), null, "an employer of another faction is never used");
  const pirates = owners.EMPLOYERS.filter((row) => row.pirate);
  assert.equal(pick({ employers: pirates }), null);
});

test("the economy port hands the row's faction to the credit", () => {
  const seen = [];
  const { economy } = port(null, { creditStock: (details) => { seen.push(details); return { success: true }; } });
  economy.reserve(row());
  economy.settle("7:3008416:1", { paidCents: 632500, at: 2000 });
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].corporationID, seen[0].factionID, seen[0].stationID, seen[0].typeID, seen[0].quantity],
    [NPC_AGENT_CORP, FACTION, STATION, TRITANIUM, 1000]);
  assert.equal(seen[0].token, "lu-mission:7:3008416:1");
});

// Coordinator 18 Nov: prove the nuance. A REAL board-created supply mission already worked on the old wiring (the board row
// carries the employer corporation of the requirement); only a row naming a non-employer agent corporation (the test
// lever, or an agent that is not an employer) failed. Old wiring = credit with the row's corporation as it was.
test("real board row: credits on the OLD wiring and the new; lever row: refused on the old, credited on the new", () => {
  const oldWiring = (pool) => ({ corporationID, stationID, typeID, quantity, token, nowMs }) => pool.credit({ corporationID, stationID,
    token, items: [{ typeID, quantity }], authority: "lu-mission-delivery", nowMs });
  const newWiring = (pool) => createStockCredit({ ledger: () => ({ factionResources: pool }), owners });

  // The board's own row: listShortages() over a pending requirement of the employer at the station.
  const probe = createEconomyPort({ accounts: () => [], accountFor: () => null, creditStock: () => ({}), commit: () => {},
    requirements: () => [{ corporationID: EMPLOYER.corporationID, stationID: STATION, typeID: TRITANIUM, remainingQuantity: 1000 }],
    employerOf: owners.getEmployer, priceOf: () => 5, nowMs: () => 1000 });
  const [shortage] = probe.listShortages();
  assert.ok(shortage, "the requirement is on the board");
  assert.equal(shortage.corporationID, EMPLOYER.corporationID, "a board row names the employer corporation");
  const boardRow = row({ key: "7:3001:1", agentID: 3001, corporationID: shortage.corporationID, factionID: shortage.factionID,
    stationID: shortage.stationID, typeID: shortage.typeID, quantity: 1000 });
  const leverRow = row({ key: "7:3008416:2", missionSequence: 2 }); // names the agent's NPC corporation, as the lever does

  for (const [label, wiring, expectBoard, expectLever] of [["old", oldWiring, true, false], ["new", newWiring, true, true]]) {
    const pool = ledgerWith();
    const { economy } = port(pool, { creditStock: wiring(pool) });
    economy.reserve(boardRow);
    economy.reserve(leverRow);
    const board = economy.settle(boardRow.key, { paidCents: 632500, at: 2000 });
    const lever = economy.settle(leverRow.key, { paidCents: 632500, at: 2000 });
    assert.equal(board.stockError === null, expectBoard, `${label}: board row ${board.stockError}`);
    assert.equal(lever.stockError === null, expectLever, `${label}: lever row ${lever.stockError}`);
    const expectedStock = (expectBoard ? 1000 : 0) + (expectLever ? 1000 : 0);
    assert.equal(pool.available(FACTION, TRITANIUM, STATION), expectedStock, `${label}: faction stock`);
    if (label === "old") assert.match(lever.stockError, /FACTION_IDENTITY_REQUIRED/);
  }
});
