"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCouriers, TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("../src/_secondary/playerCorporations/jobs/couriers");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");

const CORP = 98000001;
const JITA = 60003760;
const PERIMETER = 60000358;
const HAULER = 2129000114;
const BUSY = 2129000109;

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

// raw's contract service as the couriers use it: accept moves the package to
// the acceptor at the start station and takes the collateral; complete needs
// the package at the destination and pays collateral back plus the reward.
function fakeRaw({ contracts: list, wallets }) {
  const contracts = new Map(list.map((contract) => [contract.contractID, { ...contract }]));
  const items = new Map();
  for (const contract of contracts.values()) {
    items.set(contract.plasticWrapItemID, { itemID: contract.plasticWrapItemID, ownerID: contract.issuerID, locationID: 9.3e9 + contract.contractID, flagID: 0 });
    // raw keeps the package CONTENTS beside the wrap in the contract escrow.
    items.set(contract.plasticWrapItemID + 1000, { itemID: contract.plasticWrapItemID + 1000, ownerID: contract.issuerID, locationID: 9.3e9 + contract.contractID, flagID: 0 });
  }
  const calls = { accept: 0, complete: 0, fail: 0, moves: [] };
  return {
    calls,
    items,
    contracts,
    service: {
      listOpenForCorp: (corpID) => [...contracts.values()].filter((contract) => contract.assigneeID === corpID),
      get: (contractID) => (contracts.has(contractID) ? { ...contracts.get(contractID) } : null),
      accept: async (session, contractID) => {
        calls.accept += 1;
        const contract = contracts.get(contractID);
        if (contract.status !== 0) throw new Error("Contract is no longer outstanding");
        if (wallets[session.characterID] < contract.collateral) throw new Error("NotEnoughMoney");
        wallets[session.characterID] -= contract.collateral;
        Object.assign(contract, { status: 1, acceptorID: session.characterID });
        Object.assign(items.get(contract.plasticWrapItemID), { ownerID: session.characterID, locationID: contract.startStationID, flagID: 4 });
        assert.equal(session.stationID, contract.startStationID, "accepted where the package is");
      },
      complete: async (session, contractID) => {
        calls.complete += 1;
        const contract = contracts.get(contractID);
        if (contract.status !== 1) throw new Error("Only in-progress courier contracts can be completed.");
        const wrap = items.get(contract.plasticWrapItemID);
        if (wrap.ownerID !== contract.acceptorID || wrap.locationID !== contract.endStationID) throw new Error("The courier package must be intact at the destination.");
        wallets[contract.acceptorID] += contract.collateral + contract.reward;
        contract.status = 4;
        items.delete(contract.plasticWrapItemID);
      },
      // raw's fail-courier leg, faithful to contractRuntimeState.js:3632-3669:
      // the wrap is read AT CALL TIME. With the wrap present raw DELIVERS the
      // escrowed contents to the acceptor (the member); with it gone, the
      // packageDestroyed path destroys them. Collateral + reward refund go to
      // the issuer either way.
      fail: async (session, contractID) => {
        calls.fail += 1;
        const contract = contracts.get(contractID);
        if (contract.status !== 1) throw new Error("Only in-progress courier contracts can be failed.");
        if (session.characterID !== contract.acceptorID) throw new Error("The session is not the acceptor.");
        const wrap = items.get(contract.plasticWrapItemID);
        const escrow = 9.3e9 + contract.contractID;
        if (wrap) {
          for (const item of items.values()) {
            if (item.locationID === escrow) Object.assign(item, { ownerID: contract.acceptorID, locationID: contract.startStationID, flagID: 4 });
          }
          items.delete(contract.plasticWrapItemID);
        } else {
          for (const [itemID, item] of [...items]) if (item.locationID === escrow) items.delete(itemID);
        }
        contract.status = 7;
        wallets[contract.issuerID] = (wallets[contract.issuerID] || 0) + contract.collateral + contract.reward;
        return true;
      },
    },
    moveItem: ({ itemID, ownerID, locationID, flagID, key }) => {
      calls.moves.push(key);
      const item = items.get(itemID);
      if (!item || item.ownerID !== ownerID) return { success: false, errorMsg: "NOT_OWNER" };
      Object.assign(item, { locationID, flagID });
      return { success: true };
    },
  };
}

function courier(overrides = {}) {
  return {
    contractID: 980000000, type: 3, status: 0, issuerID: 140000005, assigneeID: CORP,
    startStationID: JITA, startSolarSystemID: 30000142, endStationID: PERIMETER, endSolarSystemID: 30000144,
    volume: 100, reward: 10000, collateral: 100000, dateExpiredMs: 10_000_000, plasticWrapItemID: 77, ...overrides,
  };
}

const BADGER_HULL = { hullID: "b-1", typeID: 648, itemID: 5001, name: "Badger" };
const haulerMember = (memberID, hulls = [BADGER_HULL]) => ({
  memberID, career: "industrialist", sub: "hauler", shipTypeID: 648, docked: true, hulls, activeHullID: hulls[0].hullID,
});

function setup({ contracts = [courier()], wallets = { [HAULER]: 200000, [BUSY]: 5e6 }, members, held = new Set(), gone = new Set() } = {}) {
  const raw = fakeRaw({ contracts, wallets });
  const repo = memRepo();
  const activeCalls = [];
  const warnings = [];
  const active = {};
  let nowMs = 1000;
  // A member in `held` holds an industry job in the member ledger.
  const ledger = createMemberLedger({ repo, table: "t", now: () => nowMs });
  for (const memberID of held) ledger.claim(CORP, memberID, { kind: "install", ref: `install:job-${memberID}` });
  const make = (extra = {}) => createCouriers({
    contracts: raw.service,
    standIn: {
      available: true,
      sessionFor: (memberID, { stationID }) => ({ success: true, data: { session: { characterID: memberID, stationID } } }),
    },
    readMembers: () => members || [
      haulerMember(BUSY),
      haulerMember(HAULER),
      { memberID: 2129000107, career: "miner", shipTypeID: 32880, docked: true },
    ],
    ledger,
    moveItem: raw.moveItem,
    getItem: (itemID) => raw.items.get(itemID) || null,
    jumps: (from, to) => (from === to ? 0 : 1),
    walletBalance: (memberID) => wallets[memberID] || 0,
    bestCargoOf: (member, volume) => {
      const CARGO = { 648: 3000, 649: 7300, 654: 550 };
      const ok = (member.hulls || []).filter((h) => (CARGO[h.typeID] || 0) >= volume).sort((a, b) => CARGO[a.typeID] - CARGO[b.typeID]);
      return ok[0] ? { hullID: ok[0].hullID, typeID: ok[0].typeID, name: ok[0].name, m3: volume } : null;
    },
    setActiveHull: (memberID, hullID, expected) => {
      activeCalls.push([memberID, hullID, expected]);
      // A ship in `gone` went back to the corp: it cannot be switched to.
      if (gone.has(hullID === null ? "*" : hullID)) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_NO_SHIP" };
      if (expected === undefined || (active[memberID] || null) === expected) active[memberID] = hullID;
      return { success: true };
    },
    stationName: (id) => ({ [JITA]: "Jita IV-4", [PERIMETER]: "Perimeter VI" }[id] || `station ${id}`),
    repo,
    table: "t",
    log: { warn: (message) => warnings.push(message) },
    now: () => nowMs,
    ...extra,
  });
  return { raw, repo, wallets, ledger, make, activeCalls, active, warnings, couriers: make(), setNow: (value) => { nowMs = value; } };
}

test("a free industrialist accepts, flies the trip, delivers and is paid; nothing runs twice", async () => {
  const { raw, wallets, couriers, setNow } = setup({ held: new Set([BUSY]) });
  await couriers.tick(CORP);
  assert.equal(raw.contracts.get(980000000).acceptorID, HAULER, "the member on a corp job is passed over");
  assert.equal(wallets[HAULER], 100000, "collateral from the member's wallet");
  assert.equal(couriers.isHauling(CORP, HAULER), true);
  assert.equal(couriers.describeMember(CORP, HAULER), "hauling a courier contract to Perimeter VI in Badger");
  const trip = TRIP_BASE_MS + TRIP_PER_JUMP_MS;
  assert.equal(couriers.describe(CORP).active[0].secondsLeft, trip / 1000);
  // Not there yet.
  setNow(1000 + trip - 1);
  await couriers.tick(CORP);
  assert.equal(raw.calls.complete, 0);
  assert.equal(raw.items.get(77).locationID, JITA);
  setNow(1000 + trip);
  await couriers.tick(CORP);
  assert.equal(raw.contracts.get(980000000).status, 4);
  assert.equal(wallets[HAULER], 210000, "collateral back plus the reward");
  assert.equal(couriers.isHauling(CORP, HAULER), false);
  assert.deepEqual(couriers.describe(CORP).recent.map((line) => [line.contractID, line.outcome, line.to]), [[980000000, "delivered", "Perimeter VI"]]);
  await couriers.tick(CORP);
  assert.deepEqual([raw.calls.accept, raw.calls.complete], [1, 1]);
});

test("a restart in any stage resumes from raw's contract: no second accept, the package moved once", async () => {
  const { raw, repo, make, setNow } = setup();
  // Saved "accepting", but raw had already accepted before the restart.
  repo.rows[`/couriers/${CORP}/980000000`] = { contractID: 980000000, memberID: HAULER, stage: "accepting", startStationID: JITA, endStationID: PERIMETER, reward: 10000 };
  Object.assign(raw.contracts.get(980000000), { status: 1, acceptorID: HAULER });
  Object.assign(raw.items.get(77), { ownerID: HAULER, locationID: JITA, flagID: 4 });
  await make().tick(CORP);
  assert.equal(raw.calls.accept, 0);
  assert.equal(repo.rows[`/couriers/${CORP}/980000000`].stage, "travelling");
  // Saved "delivering" with the package already at the destination.
  repo.rows[`/couriers/${CORP}/980000000`].stage = "delivering";
  raw.items.get(77).locationID = PERIMETER;
  setNow(10_000_000 - 1);
  await make().tick(CORP);
  assert.deepEqual(raw.calls.moves, []);
  assert.equal(raw.contracts.get(980000000).status, 4);
});

test("what no free Hauler can take is shown with the reason; expired and other corps' contracts are left", async () => {
  const { raw, couriers } = setup({
    contracts: [
      courier({ contractID: 1, plasticWrapItemID: 101, volume: 5000 }),
      courier({ contractID: 2, plasticWrapItemID: 102, collateral: 9e9 }),
      courier({ contractID: 3, plasticWrapItemID: 103, dateExpiredMs: 500 }),
      courier({ contractID: 4, plasticWrapItemID: 104, assigneeID: 98000002 }),
    ],
  });
  await couriers.tick(CORP);
  assert.equal(raw.calls.accept, 0);
  assert.deepEqual(couriers.describe(CORP).blocked.map((line) => line.text), [
    "Courier Jita IV-4 to Perimeter VI (5,000 m3): no free Hauler's hull holds it",
    "Courier Jita IV-4 to Perimeter VI: collateral 9,000,000,000 ISK is more than any free Hauler has",
  ]);
});

test("the issuer never hauls its own contract, and a contract taken by someone else is dropped", async () => {
  const { raw, repo, couriers } = setup({ contracts: [courier({ issuerID: HAULER })], wallets: { [HAULER]: 1e6, [BUSY]: 0 } });
  await couriers.tick(CORP);
  assert.equal(raw.calls.accept, 0);
  // Someone else accepted it meanwhile.
  repo.rows[`/couriers/${CORP}/980000000`] = { contractID: 980000000, memberID: BUSY, stage: "accepting", endStationID: PERIMETER };
  Object.assign(raw.contracts.get(980000000), { status: 1, acceptorID: 90000001 });
  await couriers.tick(CORP);
  assert.equal(repo.rows[`/couriers/${CORP}/980000000`], undefined);
  assert.equal(couriers.describe(CORP).recent[0].outcome, "taken");
});

const TAYRA_HULL = { hullID: "t-1", typeID: 649, itemID: 5002, name: "Tayra" };
const KRYOS_HULL = { hullID: "k-1", typeID: 654, itemID: 5003, name: "Kryos" };

test("a pilot with Tayra and Kryos takes a 6,000 m3 package in the Tayra", async () => {
  const { repo, activeCalls, couriers } = setup({
    contracts: [courier({ volume: 6000 })],
    members: [haulerMember(HAULER, [KRYOS_HULL, TAYRA_HULL])],
  });
  await couriers.tick(CORP);
  const haul = repo.rows[`/couriers/${CORP}/980000000`];
  assert.deepEqual([haul.hullID, haul.hullName, haul.previousHullID, haul.stage], ["t-1", "Tayra", "k-1", "travelling"]);
  assert.deepEqual(activeCalls, [[HAULER, "t-1", undefined]]);
  assert.equal(couriers.describe(CORP).active[0].ship, "Tayra");
});

test("a pilot with only a Kryos is not picked, and the Plans page says no free Hauler's hull holds it", async () => {
  const { raw, couriers } = setup({
    contracts: [courier({ volume: 6000 })],
    members: [haulerMember(HAULER, [KRYOS_HULL])],
  });
  await couriers.tick(CORP);
  assert.equal(raw.calls.accept, 0);
  assert.deepEqual(couriers.describe(CORP).blocked.map((line) => line.text), [
    "Courier Jita IV-4 to Perimeter VI (6,000 m3): no free Hauler's hull holds it",
  ]);
});

test("an industrialist who is not a Hauler never hauls", async () => {
  const { raw, couriers } = setup({ members: [{ ...haulerMember(HAULER), sub: "trader" }] });
  await couriers.tick(CORP);
  assert.equal(raw.calls.accept, 0);
  assert.equal(couriers.isHauling(CORP, HAULER), false);
});

test("the active hull is restored after delivery, also across a restart", async () => {
  const { raw, make, activeCalls, setNow } = setup({
    contracts: [courier({ volume: 6000 })],
    members: [haulerMember(HAULER, [{ ...BADGER_HULL }, TAYRA_HULL])],
  });
  await make().tick(CORP);
  assert.equal(raw.contracts.get(980000000).acceptorID, HAULER);
  assert.deepEqual(activeCalls[0], [HAULER, "t-1", undefined]);
  // A restart: a new instance over the same repo, after the arrival.
  setNow(1000 + TRIP_BASE_MS + TRIP_PER_JUMP_MS);
  await make().tick(CORP);
  assert.equal(raw.contracts.get(980000000).status, 4);
  assert.deepEqual(activeCalls[activeCalls.length - 1], [HAULER, "b-1", "t-1"]);
});

test("when the previous ship went back during the haul, the member lands in its best flyable ship", async () => {
  const gone = new Set();
  const { raw, make, activeCalls, active, warnings, setNow } = setup({
    contracts: [courier({ volume: 6000 })],
    members: [haulerMember(HAULER, [{ ...BADGER_HULL }, TAYRA_HULL])],
    gone,
  });
  await make().tick(CORP);
  assert.equal(active[HAULER], "t-1");
  gone.add("b-1");
  setNow(1000 + TRIP_BASE_MS + TRIP_PER_JUMP_MS);
  await make().tick(CORP);
  assert.equal(raw.contracts.get(980000000).status, 4);
  assert.deepEqual(activeCalls.slice(-2), [[HAULER, "b-1", "t-1"], [HAULER, null, "t-1"]]);
  assert.equal(active[HAULER], null, "the retry asks for the best flyable ship, guarded by the hauled one");
  assert.deepEqual(warnings, []);
});

test("a refusal when leaving the hauled ship is a warning, and the haul still closes", async () => {
  // The previous ship is gone and nothing else can be boarded either ("*").
  const { raw, make, warnings, setNow } = setup({
    contracts: [courier({ volume: 6000 })],
    members: [haulerMember(HAULER, [{ ...BADGER_HULL }, TAYRA_HULL])],
    gone: new Set(["b-1", "*"]),
  });
  await make().tick(CORP);
  setNow(1000 + TRIP_BASE_MS + TRIP_PER_JUMP_MS);
  await make().tick(CORP);
  assert.equal(raw.contracts.get(980000000).status, 4);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not leave Tayra: PLAYER_CORP_MEMBER_NO_SHIP/);
});

test("a hull is in use only while its haul is open", async () => {
  const { couriers, setNow } = setup({ contracts: [courier({ volume: 6000 })], members: [haulerMember(HAULER, [TAYRA_HULL])] });
  await couriers.tick(CORP);
  assert.equal(couriers.isFlying(CORP, HAULER, "t-1"), true);
  assert.equal(couriers.isFlying(CORP, HAULER, "b-1"), false);
  setNow(1000 + TRIP_BASE_MS + TRIP_PER_JUMP_MS);
  await couriers.tick(CORP);
  assert.equal(couriers.isFlying(CORP, HAULER, "t-1"), false);
});

test("member ledger: a Hauler held by another kind is passed over; the courier hold lasts until the haul closes", async () => {
  const first = 90000001;
  const second = 90000002;
  const { raw, ledger, couriers, setNow } = setup({
    members: [haulerMember(first), haulerMember(second)],
    wallets: { [first]: 5e6, [second]: 5e6 },
  });
  // The first Hauler flies a center delivery (its ledger hold): the second takes the contract.
  assert.equal(ledger.claim(CORP, first, { kind: "haul", ref: "haul:d-1" }).success, true);
  await couriers.tick(CORP);
  assert.equal(raw.contracts.get(980000000).acceptorID, second);
  assert.deepEqual(ledger.holder(CORP, second) && [ledger.holder(CORP, second).kind, ledger.holder(CORP, second).ref], ["courier", "courier:980000000"]);
  assert.deepEqual(couriers.active(CORP).map((entry) => [entry.memberID, entry.ref]), [[second, "courier:980000000"]]);
  setNow(1000 + TRIP_BASE_MS + TRIP_PER_JUMP_MS);
  await couriers.tick(CORP);
  assert.equal(raw.contracts.get(980000000).status, 4);
  assert.equal(ledger.isFree(CORP, second), true, "released when the haul closes");
  assert.equal(ledger.holder(CORP, first).ref, "haul:d-1", "another system's hold is left alone");
});

test("member ledger: a member on a fleet op takes no courier contract", async () => {
  const first = 90000001;
  const second = 90000002;
  const { raw, ledger, couriers } = setup({
    members: [haulerMember(first), haulerMember(second)],
    wallets: { [first]: 5e6, [second]: 5e6 },
  });
  assert.equal(ledger.claim(CORP, first, { kind: "op", ref: `op:${CORP}-1:${first}` }).success, true);
  await couriers.tick(CORP);
  assert.equal(raw.contracts.get(980000000).acceptorID, second, "the member on the op is passed over");
  assert.equal(ledger.holder(CORP, first).kind, "op", "its op hold is left alone");
});

// Work queue step 2: the contracts as orders on the queue.
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");

// The setup with a queue; `claimFails` are members whose claim another system wins.
function queued(options = {}, { claimFails = new Set() } = {}) {
  const base = setup(options);
  const ledger = { ...base.ledger, claim: (corpID, memberID, request) => (claimFails.has(memberID)
    ? { success: false, errorMsg: "MEMBER_BUSY" } : base.ledger.claim(corpID, memberID, request)) };
  const memberList = options.members || [haulerMember(BUSY), haulerMember(HAULER)];
  const infoLines = [];
  const queue = createWorkQueue({ repo: base.repo, table: "t", ledger, members: () => memberList.map((member) => ({ ...member })),
    now: () => 1000, log: { warn() {}, info: (line) => infoLines.push(line) } });
  return { ...base, queue, infoLines, couriers: base.make({ ledger, queue }) };
}

test("work queue: an open contract is an order; the dispatcher gives it to a Hauler under the courier:<id> hold", async () => {
  const { raw, ledger, queue, couriers, infoLines } = queued({ held: new Set([BUSY]) });
  await couriers.tick(CORP);
  // tick publishes; it does not take.
  assert.equal(raw.calls.accept, 0);
  const [order] = queue.list(CORP);
  assert.deepEqual([order.orderID, order.type, order.priority, order.state], ["courier:980000000", "courier", "normal", "open"]);
  assert.match(order.reason, /^100 m3 to \S/, "a short reason: the load and where it goes");
  const out = await queue.dispatch(CORP, { types: ["haul", "courier"] });
  assert.equal(out.assigned.length, 1);
  assert.equal(raw.contracts.get(980000000).acceptorID, HAULER, "the member on a corp job is passed over");
  assert.deepEqual([ledger.holder(CORP, HAULER).kind, ledger.holder(CORP, HAULER).ref], ["courier", "courier:980000000"]);
  assert.equal(ledger.reconcile(CORP) && ledger.holder(CORP, HAULER).ref, "courier:980000000", "reconcile finds the hold backed by the haul");
  assert.equal(couriers.describe(CORP).active[0].stage, "travelling");
  assert.match(infoLines.find((line) => line.startsWith("[queue]")), new RegExp(`courier:980000000 -> member ${HAULER} waited 0 min score 0`));
  // Under way it is not listed again.
  await couriers.tick(CORP);
  assert.equal(queue.list(CORP).length, 1);
  assert.equal(queue.get(CORP, "courier:980000000").state, "assigned");
  assert.equal(raw.calls.accept, 1);
});

test("work queue: a delivered contract closes its order and frees the Hauler", async () => {
  const { raw, ledger, queue, couriers, setNow } = queued();
  await couriers.tick(CORP);
  await queue.dispatch(CORP, { types: ["courier"] });
  setNow(1000 + TRIP_BASE_MS + TRIP_PER_JUMP_MS);
  await couriers.tick(CORP);
  assert.equal(raw.contracts.get(980000000).status, 4);
  assert.equal(ledger.isFree(CORP, HAULER), true);
  const out = await queue.dispatch(CORP, { types: ["courier"] });
  assert.deepEqual(out.done, ["courier:980000000"]);
  assert.deepEqual(queue.list(CORP), []);
  await couriers.tick(CORP);
  assert.deepEqual(queue.list(CORP), [], "a finished contract is not listed");
});

test("work queue: a failed ledger claim passes over that Hauler, not the contract", async () => {
  const first = 90000001;
  const second = 90000002;
  const { raw, queue, couriers } = queued({
    members: [haulerMember(first), haulerMember(second)],
    wallets: { [first]: 5e6, [second]: 5e6 },
  }, { claimFails: new Set([first]) });
  await couriers.tick(CORP);
  await queue.dispatch(CORP, { types: ["courier"] });
  assert.equal(raw.contracts.get(980000000).acceptorID, second);
});

test("a failed ledger claim passes over that Hauler, not the contract, without a queue too", async () => {
  const first = 90000001;
  const second = 90000002;
  const base = setup({ members: [haulerMember(first), haulerMember(second)], wallets: { [first]: 5e6, [second]: 5e6 } });
  const ledger = { ...base.ledger, claim: (corpID, memberID, request) => (memberID === first
    ? { success: false, errorMsg: "MEMBER_BUSY" } : base.ledger.claim(corpID, memberID, request)) };
  await base.make({ ledger }).tick(CORP);
  assert.equal(base.raw.contracts.get(980000000).acceptorID, second);
});

test("work queue: what no free Hauler can take stays open and shows the reason", async () => {
  const { raw, queue, couriers } = queued({
    contracts: [
      courier({ contractID: 1, plasticWrapItemID: 101, volume: 5000 }),
      courier({ contractID: 2, plasticWrapItemID: 102, collateral: 9e9 }),
    ],
  });
  await couriers.tick(CORP);
  await queue.dispatch(CORP, { types: ["courier"] });
  assert.equal(raw.calls.accept, 0);
  assert.deepEqual(couriers.describe(CORP).blocked.map((line) => line.text), [
    "Courier Jita IV-4 to Perimeter VI (5,000 m3): no free Hauler's hull holds it",
    "Courier Jita IV-4 to Perimeter VI: collateral 9,000,000,000 ISK is more than any free Hauler has",
  ]);
  assert.equal(queue.list(CORP).every((order) => order.state === "open"), true);
});

test("work queue: with several free Haulers the reason is the one that came closest (collateral over no hold), as without a queue", async () => {
  // The first Hauler asked has only a Kryos (too small); the second has a Badger but not the collateral.
  const options = {
    contracts: [courier({ volume: 1000, collateral: 9e5 })],
    wallets: { [HAULER]: 200000, [BUSY]: 5e6 },
    members: [haulerMember(BUSY, [KRYOS_HULL]), haulerMember(HAULER)],
  };
  const expected = ["Courier Jita IV-4 to Perimeter VI: collateral 900,000 ISK is more than any free Hauler has"];
  const { raw, queue, couriers } = queued(options);
  await couriers.tick(CORP);
  await queue.dispatch(CORP, { types: ["courier"] });
  assert.equal(raw.calls.accept, 0);
  assert.deepEqual(couriers.describe(CORP).blocked.map((line) => line.text), expected);

  const legacy = setup(options).make();
  await legacy.tick(CORP);
  assert.deepEqual(legacy.describe(CORP).blocked.map((line) => line.text), expected);
});

// b34 hauling in view: the trips a corp is flying, read-only, for the on-grid presence.
test("hauling in view: trips() lists a travelling haul with its route ends and clock, and is read-only", async () => {
  const { repo, couriers, make, setNow } = setup({ held: new Set([BUSY]) });
  assert.deepEqual(couriers.trips(CORP), [], "nothing flies before a haul starts");
  await couriers.tick(CORP);
  const trip = TRIP_BASE_MS + TRIP_PER_JUMP_MS;
  const before = JSON.stringify(repo.rows);
  assert.deepEqual(couriers.trips(CORP), [{
    key: "courier:980000000", kind: "courier", corporationID: CORP, characterID: HAULER, hullID: "b-1", hullTypeID: 648,
    fromSystemID: 30000142, toSystemID: 30000144, startedAtMs: 1000, arriveAtMs: 1000 + trip,
  }]);
  assert.equal(JSON.stringify(repo.rows), before, "listing writes nothing");
  assert.deepEqual(make().trips(CORP), couriers.trips(CORP), "a restart reads the same trip (the saved clock is the only clock)");
  assert.deepEqual(couriers.trips(CORP + 1), [], "another corp's hauls are not listed");
  setNow(1000 + trip);
  await couriers.tick(CORP);
  assert.deepEqual(couriers.trips(CORP), [], "a delivered haul is no trip");
});

test("73: a courier detours only when the detour still fits the contract time, and records its jumps", async () => {
  // The deadline is far: the 3-jump detour is flown and saved on the haul.
  const fits = setup();
  const detouring = fits.make({ planTrip: () => ({ detoured: true, jumps: 3 }) });
  fits.setNow(1000);
  await detouring.tick(CORP);
  const row = fits.repo.rows[`/couriers/${CORP}/980000000`];
  assert.equal(row.stage, "travelling");
  assert.equal(row.tripJumps, 3, "the detour's jump count is saved");
  assert.equal(row.arriveAtMs - 1000, TRIP_BASE_MS + 3 * TRIP_PER_JUMP_MS, "the detour is flown");
  assert.equal(detouring.trips(CORP)[0].startedAtMs, 1000, "the replay uses the recorded detour, not a fresh route");
  // The contract deadline only allows the normal one jump: no fitting detour,
  // and a courier never waits -- it goes the normal way.
  const tight = setup({ contracts: [courier({ dateExpiredMs: 1000 + TRIP_BASE_MS + TRIP_PER_JUMP_MS + 1 })] });
  const tightCouriers = tight.make({ planTrip: () => ({ detoured: true, jumps: 3 }) });
  tight.setNow(1000);
  await tightCouriers.tick(CORP);
  const tightRow = tight.repo.rows[`/couriers/${CORP}/980000000`];
  assert.equal(tightRow.tripJumps, 1, "the normal route, never a wait");
  assert.equal(tightRow.arriveAtMs - 1000, TRIP_BASE_MS + TRIP_PER_JUMP_MS);
});

test("73c: a courier hull killed mid-trip loses ship and package once; the trip ends as lost", async () => {
  const losses = [];
  const destroyed = [];
  const deps = {
    recordLoss: (request) => { losses.push(request); return { success: true }; },
    destroyItem: (itemID) => { destroyed.push(itemID); s.raw.items.delete(itemID); return { success: true }; },
  };
  const s = setup({ held: new Set([BUSY]) });
  await s.couriers.tick(CORP);
  assert.equal(s.repo.rows[`/couriers/${CORP}/980000000`].stage, "travelling");
  // The presence reports the kill with the trip's own key; the marker is saved.
  const marked = s.make(deps).markLost(CORP, "courier:980000000", { atMs: 2000, systemID: 30000142 });
  assert.deepEqual(marked, { success: true, data: { key: "courier:980000000" } });
  assert.equal(s.repo.rows[`/couriers/${CORP}/980000000`].lostAtMs, 2000, "the marker is on the haul's own row");
  assert.deepEqual(s.make(deps).trips(CORP), [], "a lost trip is not drawn again");
  // A restart between the kill and the settle: a fresh module over the same row.
  await s.make(deps).tick(CORP);
  assert.deepEqual(losses.map((loss) => [loss.characterID, loss.key, loss.solarSystemID]),
    [[HAULER, "courier:980000000", 30000142]], "one loss, under the trip's key");
  // The contract fails the raw way as its acceptor would: the wrap is removed
  // FIRST so raw takes its packageDestroyed path, then the contract fails and
  // collateral/reward settle to the issuer, once.
  assert.deepEqual(destroyed, [77], "the wrap is removed before the fail (raw's destroy path)");
  assert.equal(s.raw.calls.fail, 1, "the contract is failed through raw");
  assert.equal(s.raw.contracts.get(980000000).status, 7, "failed, never delivered");
  assert.equal(s.raw.items.get(77), undefined, "the wrap is gone");
  assert.equal([...s.raw.items.values()].some((item) => item.ownerID === HAULER), false, "no package content reaches the member");
  assert.equal(s.raw.items.get(1077), undefined, "the package contents are destroyed, not delivered");
  assert.equal(s.wallets[140000005], 110000, "collateral + reward refund reach the issuer");
  assert.equal(s.wallets[HAULER], 100000, "the member keeps the collateral loss (debited at accept)");
  assert.equal(s.raw.calls.complete, 0, "never delivered");
  assert.equal(s.repo.rows[`/couriers/${CORP}/980000000`], undefined, "the haul record is closed");
  assert.equal(s.make(deps).describe(CORP).recent[0].outcome, "lost", "the history says lost");
  // A restart after the settle books nothing more.
  await s.make(deps).tick(CORP);
  assert.equal(losses.length, 1);
  assert.equal(s.raw.calls.fail, 1, "the fail is not repeated");
});

test("73c: a loss already booked under the trip key (the member is podded) is not booked twice", async () => {
  const losses = [];
  const s = setup({ held: new Set([BUSY]) });
  await s.couriers.tick(CORP);
  const deps = {
    recordLoss: (request) => { losses.push(request); return { success: false, errorMsg: "PLAYER_CORP_MEMBER_PODDED" }; },
    destroyItem: (itemID) => { s.raw.items.delete(itemID); return { success: true }; },
  };
  s.make(deps).markLost(CORP, "courier:980000000", { atMs: 2000, systemID: 30000142 });
  await s.make(deps).tick(CORP);
  assert.equal(losses.length, 1, "one attempt");
  assert.equal(s.repo.rows[`/couriers/${CORP}/980000000`], undefined, "the trip still ends through its settle");
  assert.equal(s.raw.calls.complete, 0);
  assert.equal(s.raw.contracts.get(980000000).status, 7, "the contract still fails the raw way");
});

test("73c: a long-downtime restart with a replacement hull still books ONE loss (key replay, not the pod clock)", async () => {
  const losses = [];
  const s = setup({ held: new Set([BUSY]) });
  await s.couriers.tick(CORP);
  // The kill settled once (loss booked, then the process died before finish);
  // downtime outlasted the pod and the member already flies a replacement hull,
  // so the PODDED refusal is no longer the guard.
  const key = "courier:980000000";
  s.repo.rows[`/couriers/${CORP}/980000000`] = { ...s.repo.rows[`/couriers/${CORP}/980000000`], lostAtMs: 2000, lostSystemID: 30000142 };
  const deps = {
    recordLoss: (request) => { losses.push(request); return { success: true }; },
    destroyItem: (itemID) => { s.raw.items.delete(itemID); return { success: true }; },
    lastLossOf: (characterID) => (characterID === HAULER ? { key } : null),
  };
  await s.make(deps).tick(CORP);
  assert.equal(losses.length, 0, "the booked key is not booked again, whatever the pod state");
  assert.equal(s.repo.rows[`/couriers/${CORP}/980000000`], undefined, "the trip still ends through its settle");
  assert.equal(s.raw.calls.fail, 1, "the contract still fails the raw way");
});

test("73c: a kill reported after the trip closed books no loss (the accepted late-kill bound)", async () => {
  const s = setup({ held: new Set([BUSY]) });
  await s.couriers.tick(CORP);
  assert.deepEqual(s.make({}).markLost(CORP, "courier:424242", { atMs: 2000, systemID: 1 }),
    { success: false, errorMsg: "COURIER_HAUL_NOT_FOUND" }, "a closed or unknown trip is refused");
  s.repo.rows[`/couriers/${CORP}/980000000`].stage = "delivering";
  assert.deepEqual(s.make({}).markLost(CORP, "courier:980000000", { atMs: 2000, systemID: 1 }),
    { success: false, errorMsg: "COURIER_NOT_TRAVELLING" }, "a trip past its clock is refused");
  assert.equal(s.repo.rows[`/couriers/${CORP}/980000000`].lostAtMs, undefined, "nothing is marked: the bound is pinned");
});

test("73c: if the wrap cannot be removed the contract is never failed (a later issuer fail would hand the contents to the member)", async () => {
  const losses = [];
  const s = setup({ held: new Set([BUSY]) });
  await s.couriers.tick(CORP);
  const deps = {
    recordLoss: (request) => { losses.push(request); return { success: true }; },
    destroyItem: () => ({ success: false, errorMsg: "REFUSED" }),
  };
  s.make(deps).markLost(CORP, "courier:980000000", { atMs: 2000, systemID: 30000142 });
  await s.make(deps).tick(CORP);
  assert.equal(s.raw.calls.fail, 0, "never failed with the wrap in place");
  assert.equal(s.raw.contracts.get(980000000).status, 1, "left in progress; the issuer can fail it after the deadline");
  assert.equal(s.raw.items.get(1077).ownerID, 140000005, "the contents stay in the issuer's escrow, not the member's");
  assert.equal(s.repo.rows[`/couriers/${CORP}/980000000`], undefined, "the trip still ends as lost");
  assert.equal(losses.length, 1);
});

test("73c: the loss takes the hauled hull's itemID, never the active ship (a refused board)", async () => {
  const losses = [];
  const s = setup({
    members: [{ ...haulerMember(HAULER, [BADGER_HULL, TAYRA_HULL]), activeHullID: "t-1" }],
    gone: new Set(["b-1"]),
  });
  const deps = { recordLoss: (request) => { losses.push(request); return { success: true }; }, destroyItem: (itemID) => { s.raw.items.delete(itemID); return { success: true }; } };
  await s.couriers.tick(CORP);
  assert.equal(s.repo.rows[`/couriers/${CORP}/980000000`].hullID, "b-1", "the haul's own hull");
  assert.match(s.warnings.join(" "), /could not board/, "boarding was refused: the active ship is still the Tayra");
  s.make(deps).markLost(CORP, "courier:980000000", { atMs: 2000, systemID: 30000142 });
  await s.make(deps).tick(CORP);
  assert.equal(losses.length, 1);
  assert.equal(losses[0].hullItemID, BADGER_HULL.itemID, "the hauled hull's itemID, not the active ship's");
});

// Item 87 P1 (lane A2, owner Q6): the flight is the truth for the trip. When
// the member's mover was dispatched, the haul's arrival is the FLIGHT's own
// estimate (corpJourneys.timing), not the old TRIP_BASE_MS clock: the haul is
// not there at the clock's end and is there at the flight's ETA. RED on
// revert: the first assertion below names the clock the old code saved.
test("item 87: a courier's travelling record follows the flight ETA, not the old trip clock (Q6)", async () => {
  const clockMs = TRIP_BASE_MS + TRIP_PER_JUMP_MS; // 3 min over one jump
  const flightEtaMs = 11 * 60 * 1000;
  const flown = [];
  const { raw, repo, make, setNow } = setup({ held: new Set([BUSY]) });
  const couriers = make({
    flightTrip: (request) => {
      flown.push(request);
      return { success: true, data: { startedAtMs: 1000, arriveAtMs: 1000 + flightEtaMs, flightID: `corp:${request.characterID}` } };
    },
  });
  await couriers.tick(CORP);
  const haul = repo.rows[`/couriers/${CORP}/980000000`];
  assert.equal(haul.stage, "travelling");
  assert.equal(haul.arriveAtMs, 1000 + flightEtaMs, "the flight's ETA");
  assert.notEqual(haul.arriveAtMs, 1000 + clockMs, "not the old trip clock");
  assert.equal(haul.flightID, `corp:${HAULER}`);
  assert.deepEqual(flown.map((request) => [request.fromSystemID, request.toSystemID, request.fromStationID, request.toStationID]),
    [[30000142, 30000144, JITA, PERIMETER]], "the leg asked of the mover is the contract's");
  // The trip record published for the on-grid presence follows the same flight.
  assert.deepEqual(couriers.trips(CORP).map((trip) => [trip.startedAtMs, trip.arriveAtMs]),
    [[1000, 1000 + flightEtaMs]]);
  // Not there when the old clock ends; there at the flight's ETA.
  setNow(1000 + clockMs);
  await couriers.tick(CORP);
  assert.equal(raw.calls.complete, 0, "the old clock would have delivered here");
  assert.equal(raw.contracts.get(980000000).status, 1);
  setNow(1000 + flightEtaMs);
  await couriers.tick(CORP);
  assert.equal(raw.contracts.get(980000000).status, 4, "delivered at the flight's ETA");
  assert.equal(raw.calls.complete, 1);
});

// Item 87 fixB, BC2(iv)/R1 (binding design, CORP-PRESENCE-DESIGN:105-108): a
// hull lost while its cargo is PARKED keeps the wrap; the hull loss is booked
// once and the trip is not settled lost - it resumes and delivers once later.
test("87 BC2(iv)/R1 (fixB): a courier hull lost while PARKED keeps the wrap; the trip resumes and delivers once", async () => {
  const { registerCargoParkGuard, clearCargoParkGuard } = require("../src/_secondary/playerCorporations/jobs/cargoParkGuard");
  const losses = [];
  const destroyed = [];
  const resumes = [];
  const s = setup({ held: new Set([BUSY]) });
  await s.couriers.tick(CORP);
  const rowOf = () => s.repo.rows[`/couriers/${CORP}/980000000`];
  assert.equal(rowOf().stage, "travelling");
  const deps = {
    recordLoss: (request) => { losses.push(request); return { success: true }; },
    destroyItem: (itemID) => { destroyed.push(itemID); s.raw.items.delete(itemID); return { success: true }; },
  };
  try {
    registerCargoParkGuard({
      isParked: (characterID, contractID) => contractID === 980000000 && characterID === HAULER
        ? { opID: "98000001-7", stationID: JITA, officeID: 0 } : null,
      onResume: (characterID, contractID, park) => resumes.push([characterID, contractID, park]),
    });
    await s.make(deps).tick(CORP);
    assert.equal(rowOf().stage, "travelling", "parked: the trip waits");
    assert.ok(rowOf().cargoPark, "the park is on the trip record");
    assert.equal(s.raw.calls.complete, 0);
    // The hull is reported lost while parked: the hull loss books once, the
    // wrap stays and the contract stays in progress.
    const marked = s.make(deps).markLost(CORP, "courier:980000000", { atMs: 3000, systemID: 30000142 });
    assert.deepEqual(marked, { success: true, data: { key: "courier:980000000", parked: true } }, "the kill sees the park");
    assert.equal(rowOf().lostAtMs, undefined, "no lost marker while parked: the trip is not settled lost");
    assert.equal(rowOf().hullLostAtMs, 3000, "the hull loss has its own marker");
    assert.deepEqual(losses.map((loss) => [loss.key, loss.hullItemID]), [["courier:980000000", 5001]],
      "one hull loss, under the trip key, for the hauled hull");
    assert.equal(s.raw.items.get(77).locationID, JITA, "the wrap stays where the park left it (not destroyed)");
    assert.equal(s.raw.contracts.get(980000000).status, 1, "the contract is still in progress");
    assert.deepEqual(destroyed, [], "nothing is destroyed for a parked kill");
    // A restart mid-park: still paused, nothing booked twice.
    await s.make(deps).tick(CORP);
    assert.equal(rowOf().stage, "travelling");
    assert.equal(losses.length, 1, "a restart books no second hull loss");
    // The park clears (the op hands the trip back): the trip resumes from its
    // own stage and delivers the wrap exactly once.
    registerCargoParkGuard({ isParked: () => null, onResume: (characterID, contractID, park) => resumes.push([characterID, contractID, park]) });
    s.setNow(1000 + TRIP_BASE_MS + TRIP_PER_JUMP_MS);
    await s.make(deps).tick(CORP);
    assert.deepEqual(resumes.map((entry) => entry[1]), [980000000], "onResume once");
    assert.equal(s.raw.contracts.get(980000000).status, 4, "delivered");
    assert.equal(s.raw.calls.complete, 1, "one delivery");
    assert.equal(s.raw.calls.fail, 0, "never failed (the old revert outcome)");
    assert.equal(losses.length, 1, "the hull loss is not booked again after the park clears");
    assert.equal(s.wallets[HAULER], 210000, "collateral back plus the reward: no ISK charged twice");
    assert.equal(rowOf(), undefined, "the trip record is closed");
    await s.make(deps).tick(CORP);
    assert.equal(s.raw.calls.complete, 1, "a replay delivers nothing second");
  } finally {
    clearCargoParkGuard();
  }
});

// Item 87 fixR12 (S1): a Hauler a corp operation holds by its flight claim is not given the courier; the planner takes
// the free one, and no haul flight is asked for the op's pilot.
test("R54 (fixR12) a courier skips a Hauler an op holds (flight claim) and the free Hauler takes it; mirror: no claim, the first takes it", async () => {
  const flown = [];
  const flightTrip = (request) => { flown.push(request.characterID); return { success: true, data: { startedAtMs: 1000, arriveAtMs: 1000 + 600000, flightID: `corp:${request.characterID}` } }; };
  const held = setup();
  const heldCouriers = held.make({ flightTrip, heldByOp: (memberID) => memberID === BUSY });
  await heldCouriers.tick(CORP);
  assert.deepEqual(flown, [HAULER], "only the free Hauler's mover was asked to fly");
  assert.equal(held.repo.rows[`/couriers/${CORP}/980000000`].memberID, HAULER);
  const open = [];
  const free = setup();
  await free.make({ flightTrip: (request) => { open.push(request.characterID); return null; }, heldByOp: () => false }).tick(CORP);
  assert.deepEqual(open, [BUSY], "mirror: nobody held, the first Hauler takes it");
});
