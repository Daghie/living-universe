"use strict";
// 1.0.1 B4-1 (flaws F5 + F7, Ops ON worlds only; coord design call 20 Dec):
//   F5 a refused ore deposit at op close (office lost / moved) must NOT lose the ore: the delivery stays pending, the
//      pinned office is cleared, each poll retries at the corp's current office, the op waits 'returning' and says why.
//   F7 (option B) receipts are NEVER dropped (each is the dedupe record): a running mining op that nears the 2048 receipt
//      cap starts its normal return, so the hard refusal is never reached and a replay of an old receipt stays a duplicate.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createOps } = require("../src/_secondary/playerCorporations/playerCorpOps");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CORP = 98000001, CEO = 140000001, SYSTEM = 30000144, HOME_STATION = 60003760, VENTURE = 32880, BELT = 40009001;
const request = { corporationID: CORP, requestedByCharacterID: CEO };
const clone = (v) => JSON.parse(JSON.stringify(v));
const total = (lines) => (Array.isArray(lines) ? lines.reduce((s, l) => s + (Number(l.quantity) || 0), 0) : Object.values(lines || {}).reduce((s, q) => s + (Number(q) || 0), 0));

function harness({ dropImpl, idleMining, officeFor } = {}) {
  let nowMs = 1_000_000;
  const rows = new Map(), logs = [], drops = [];
  let saves = 0;
  const memberRows = new Map([[2129000001, { characterID: 2129000001, corporationID: CORP, careerRole: "miner", state: "active", homeSystemID: SYSTEM,
    homeStationID: HOME_STATION, activeHullID: "h1", hangar: [{ hullID: "h1", typeID: VENTURE, name: "Venture" }], pilot: { characterName: "M" } }]]);
  const store = { getOps: (id) => (rows.has(id) ? clone(rows.get(id)) : null), saveOps: (row) => { saves += 1; rows.set(row.corporationID, clone(row)); return { success: true }; },
    listOps: () => [...rows.values()].map(clone), getMember: (id) => memberRows.get(id) || null, flushWallets: () => ({ success: true }) };
  const ops = createOps({
    store,
    members: { listMembers: () => [...memberRows.values()], getMember: (id) => memberRows.get(id) || null, isMember: (c, id) => memberRows.has(Number(id)),
      getMemberActor: () => ({ pilotSkills: [] }), publishMember: () => {} },
    ladders: { getLadder: () => [{ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [] }], listCareers: () => ["miner"] },
    simulation: { beginOp: () => ({ success: true }), endOp: () => ({ success: true }) },
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    home: { ...(officeFor ? { officeFor } : {}), dropToHangar: (req) => { const r = dropImpl ? dropImpl(req) : { success: true, data: { officeID: 1, flagID: 1 } };
      drops.push({ req: clone(req), ok: Boolean(r.success) }); return r; }, releaseReceipt: () => {} },
    idleMining: idleMining || { plan: () => ({ success: false }), commit: () => ({ success: true, data: { ore: [] } }) },
    neighbours: () => [], belts: () => [{ itemID: BELT, itemName: "Belt" }], systemName: (id) => `Sys${id}`, typeName: () => null,
    typeVolume: () => 0.1, oreValue: () => 20, log: { info: (l) => logs.push(l), warn: (l) => logs.push(l), error() {} },
    now: () => nowMs, setTimer: () => null, clearTimer: () => {},
  });
  const op = ops.create({ ...request, stagingSystemID: SYSTEM, waitAtHome: true }).data.op;
  assert.equal(ops.callOp({ ...request, opID: op.opID }).success, true);
  return { ops, op, logs, rows, drops, advance: (ms) => { nowMs += ms; }, savedOp: () => rows.get(CORP).ops[op.opID], saves: () => saves };
}

test("F5 a refused deposit at close (office lost) keeps the ore; it lands once when an office exists again", () => {
  let mined = 0, office = false;
  // the harness home HAS officeFor: the office is chosen+pinned (id 7, near staging) before the first drop, then 'lost'.
  const officeFor = () => ({ officeID: 7, stationID: 60000007 });
  const idle = { plan: (req) => ({ success: true, data: { windowMs: req.windowMs } }),
    commit: () => { mined += 500; return { success: true, data: { ore: [{ typeID: 1230, quantity: 500 }] } }; } };
  const h = harness({ idleMining: idle,
    officeFor,
    dropImpl: () => (office ? { success: true, data: { officeID: 9, stationID: 60000009, flagID: 4 } } : { success: false, errorMsg: "PLAYER_CORP_OFFICE_REQUIRED" }) });
  assert.equal(h.ops.orderSquad({ ...request, opID: h.op.opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
  for (let i = 0; i < 6; i += 1) { h.advance(10 * 60 * 1000); h.ops.processDue(); }
  assert.ok(mined > 0, "something was mined");
  assert.equal(h.ops.recall({ ...request, opID: h.op.opID }).success, true);
  for (let i = 0; i < 12; i += 1) { h.advance(10 * 60 * 1000); h.ops.processDue(); }
  const refused = h.drops.filter((d) => !d.ok).length;
  assert.ok(refused >= 1, "the refusal happened");
  const still = h.rows.get(CORP).ops[h.op.opID];
  assert.ok(still, "the op is KEPT while no office takes the ore (ore not lost)");
  assert.equal(still.deposit.done, false, "the deposit is pending, not final-undelivered");
  assert.equal(still.deposit.officeID, undefined, "the pinned office is cleared so the next try picks the current one");
  assert.ok(h.logs.some((l) => /no corp office for the ore/.test(l)), "the wait line names the reason: " + h.logs.slice(-3).join(" | "));
  assert.ok(h.drops.some((d) => d.req.officeID === 7), "the first try went to the pinned office 7 (officeFor is live in this harness)");
  // B7 interplay: while waiting with nothing new the op row is NOT rewritten (watchdog compares the row)
  const rowBefore = JSON.stringify(h.savedOp()), savesBefore = h.saves();
  for (let i = 0; i < 6; i += 1) { h.advance(10 * 60 * 1000); h.ops.processDue(); }
  assert.equal(JSON.stringify(h.savedOp()), rowBefore, "a waiting poll with nothing new leaves the op row unchanged");
  assert.equal(h.saves(), savesBefore, "no row write while waiting");
  assert.ok(h.drops.filter((d) => !d.ok).length > refused, "it still retries each poll");
  // routing used by the retry: pinned office cleared -> the 'legacy' path (no officeID, no nearSystemID): the corp's HQ
  // office as chosen by home.dropToHangar, NOT the office nearest staging (open owner rule G4, unchanged here).
  const retryReq = h.drops[h.drops.length - 1].req;
  assert.equal(retryReq.officeID, undefined, "retry sends no pinned office");
  assert.equal(retryReq.nearSystemID, undefined, "retry sends no nearSystemID (HQ-default routing)");
  office = true;
  for (let i = 0; i < 12; i += 1) { h.advance(10 * 60 * 1000); h.ops.processDue(); }
  const row = h.rows.get(CORP);
  const report = (row.reports || []).find((x) => x.opID === h.op.opID);
  assert.equal(row.ops[h.op.opID], undefined, "the op closed once an office exists");
  assert.equal(report.deposit.delivered, true, "the report says delivered");
  const good = h.drops.filter((d) => d.ok);
  assert.equal(good.length, 1, "delivered exactly once");
  assert.equal(total(good[0].req.items), mined, "every mined unit delivered");
});

function seeded(count) {
  const h = harness();
  const characterID = 2129000001, HULL = 5_000_001;
  const row = h.rows.get(CORP);
  const op = row.ops[h.op.opID];
  op.attendees[characterID].issuedHullItemID = HULL;
  op.miningDeliveryCredits = {};
  for (let i = 0; i < count; i += 1) op.miningDeliveryCredits[`corp-mining:old:${i}`] = "f" + i;
  h.rows.set(CORP, row);
  const mk = (id, units = 10) => ({ corpOp: { corporationID: CORP, opID: h.op.opID, characterID, issuedHullItemID: HULL }, manifestID: id, lines: [{ typeID: 1230, units }] });
  return { h, mk, oreOf: () => total(h.savedOp().ore) };
}

test("F7 RV-F7a: a replay of an old receipt at the cap credits ONCE (receipts are never dropped)", () => {
  const { h, mk, oreOf } = seeded(0);
  assert.equal(h.ops.creditMiningDelivery(mk("corp-mining:D")).duplicate, false);
  const row = h.rows.get(CORP);
  for (let i = 0; i < 2047; i += 1) row.ops[h.op.opID].miningDeliveryCredits[`corp-mining:fill:${i}`] = "g" + i;
  h.rows.set(CORP, row);
  const full = h.ops.creditMiningDelivery(mk("corp-mining:new:1"));
  assert.equal(full.success, false, "the hard refusal stays the backstop at the cap");
  assert.match(String(full.errorMsg), /DELIVERY_CAPACITY/);
  assert.equal(oreOf(), 10);
  const replay = h.ops.creditMiningDelivery(mk("corp-mining:D"));
  assert.equal(replay.success && replay.duplicate, true, "the oldest receipt is still held: a replay is a duplicate");
  assert.equal(oreOf(), 10, "never credited twice");
});

test("F7 an op near the receipt cap starts its return, finishes, and every receipt credits once", () => {
  const { h, mk, oreOf } = seeded(2048 - 1 - 16 - 1);   // one under the start-return line (1 attendee, margin 16)
  assert.equal(h.ops.orderSquad({ ...request, opID: h.op.opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
  for (let i = 0; i < 12 && h.savedOp().status !== "running"; i += 1) { h.advance(10 * 60 * 1000); h.ops.processDue(); }
  assert.equal(h.savedOp().status, "running", "the op is running");
  h.advance(60_000); h.ops.processDue();
  assert.equal(h.savedOp().status, "running", "one receipt under the line the op keeps running");
  assert.equal(h.ops.creditMiningDelivery(mk("corp-mining:edge:1")).duplicate, false);   // now at the line
  assert.equal(oreOf(), 10);
  h.advance(10 * 60 * 1000); h.ops.processDue();
  const st = h.rows.get(CORP).ops[h.op.opID];
  assert.ok(!st || st.status === "returning" || (h.rows.get(CORP).reports || []).some((x) => x.opID === h.op.opID), "the op started its return at cap-headroom: " + JSON.stringify(st && st.status));
  if (st) assert.equal(Object.hasOwn(st.miningDeliveryCredits, "corp-mining:old:0"), true, "no receipt was dropped");
  // the returning op still takes a late receipt exactly once, and the refusal path is never needed
  if (st && st.status === "returning") {
    assert.equal(h.ops.creditMiningDelivery(mk("corp-mining:late:1")).duplicate, false);
    assert.equal(h.ops.creditMiningDelivery(mk("corp-mining:late:1")).duplicate, true);
    assert.equal(oreOf(), 20);
  }
  for (let i = 0; i < 20; i += 1) { h.advance(10 * 60 * 1000); h.ops.processDue(); }
  const row = h.rows.get(CORP);
  assert.equal(row.ops[h.op.opID], undefined, "the op finished (never wedged)");
  const report = (row.reports || []).find((x) => x.opID === h.op.opID);
  assert.ok(report, "a report was written");
});
