"use strict";
// P8 fix round 2: reviewer rows RV1/RV2 (real createOreAnomalySites wrapper) and RV3/RV6/RV7 (ore custody), adopted from review-p8.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createOps } = require("../src/_secondary/playerCorporations/playerCorpOps");
const { createOreAnomalySites } = require("../src/_secondary/playerCorporations/mining/oreAnomalySites");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CORP = 98000001, CEO = 140000001, SYSTEM = 30000144, HOME_STATION = 60003760, VENTURE = 32880;
const A1 = 700001, A2 = 700002, BELT = 40009001;
const request = { corporationID: CORP, requestedByCharacterID: CEO };
const at = (x) => ({ x, y: 0, z: 0 });
// a raw lowsecAnomalyResources site: discovered cosmic anomaly, no defenders
const rawSite = (id, x) => ({ instanceID: id, defendersPresent: false, anchor: { itemID: id, itemName: `Ore ${id}`, position: at(x), groupID: 885 }, rocks: [{}] });

function harness({ listSites, belts = [{ itemID: BELT, itemName: "Belt" }], useWrapper = true, idleMining = null }) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const logs = [];
  const drops = [];
  const memberRows = new Map([[2129000001, { characterID: 2129000001, corporationID: CORP, careerRole: "miner", state: "active", homeSystemID: SYSTEM,
    homeStationID: HOME_STATION, activeHullID: "h1", hangar: [{ hullID: "h1", typeID: VENTURE, name: "Venture" }], pilot: { characterName: "M" } }]]);
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const store = { getOps: (id) => (rows.has(id) ? clone(rows.get(id)) : null), saveOps: (row) => { rows.set(row.corporationID, clone(row)); return { success: true }; },
    listOps: () => [...rows.values()].map(clone), getMember: (id) => memberRows.get(id) || null };
  const src = { listSites };
  const oreAnomalies = useWrapper
    ? createOreAnomalySites({ listSites: (s) => src.listSites(s), seedSite: () => {}, isUsable: () => true, isHomeBackup: () => false, log: { warn: (l) => logs.push(l) } })
    : null;
  const ops = createOps({
    store,
    members: { listMembers: () => [...memberRows.values()], getMember: (id) => memberRows.get(id) || null, isMember: (c, id) => memberRows.has(Number(id)),
      getMemberActor: () => ({ pilotSkills: [] }), publishMember: () => {} },
    ladders: { getLadder: () => [{ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [] }], listCareers: () => ["miner"] },
    simulation: { beginOp: () => ({ success: true }), endOp: () => ({ success: true }) },
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    home: { dropToHangar: (...args) => { drops.push(clone(args)); return { success: true, data: { officeID: 1, flagID: 1 } }; }, releaseReceipt: () => {} },
    idleMining: idleMining || { plan: () => ({ success: false }), commit: () => ({ success: true, data: { ore: [] } }) },
    neighbours: () => [], belts: () => belts, systemName: (id) => `Sys${id}`, typeName: () => null,
    oreAnomalies,
    typeVolume: () => 0.1, oreValue: () => 20, log: { info: (l) => logs.push(l), warn: (l) => logs.push(l), error() {} },
    now: () => nowMs, setTimer: () => null, clearTimer: () => {},
  });
  const op = ops.create({ ...request, stagingSystemID: SYSTEM, waitAtHome: true }).data.op;
  assert.equal(ops.callOp({ ...request, opID: op.opID }).success, true);
  return { ops, op, src, logs, rows, drops, advance: (ms) => { nowMs += ms; } };
}
const order = (h, beltID) => h.ops.orderSquad({ ...request, opID: h.op.opID, squadID: "miner", order: "mine", beltID });
const expire = (h, beltID) => h.ops.siteExpired({ corporationID: CORP, opID: h.op.opID, beltID, position: at(0) });
const savedOp = (h) => h.rows.get(CORP).ops[h.op.opID];

test("RV1 production wrapper: an UNREADABLE anomaly list (listSites throws) does not move the squad", () => {
  const h = harness({ listSites: () => [rawSite(A1, 0), rawSite(A2, 50)] });
  const ordered = order(h, A1);
  assert.equal(ordered.success, true, ordered.errorMsg);
  h.src.listSites = () => { throw new Error("dungeon runtime not ready"); };
  const r = expire(h, A1);
  assert.deepEqual(r.data, { expired: false }, `got ${JSON.stringify(r)}`);
  assert.equal(savedOp(h).staging.beltID, A1);
});

test("RV2 production wrapper, no belts: an UNREADABLE list does not recall the op home", () => {
  const h = harness({ listSites: () => [rawSite(A1, 0)], belts: [] });
  assert.equal(order(h, A1).success, true);
  h.src.listSites = () => { throw new Error("dungeon runtime not ready"); };
  const r = expire(h, A1);
  assert.deepEqual(r.data, { expired: false }, `got ${JSON.stringify(r)}`);
  assert.ok(["running", "rallying"].includes(savedOp(h).status), `status ${savedOp(h).status}`);
});

const total = (lines) => (Array.isArray(lines) ? lines : Object.values(lines || {})).reduce((s, l) => s + (Number(l.quantity) || 0), 0);
function seedOre(h, qty) {
  const row = h.rows.get(CORP);
  const op = row.ops[h.op.opID];
  op.ore = [{ typeID: 1230, quantity: qty }];
  for (const a of Object.values(op.attendees || {})) { a.ore = [{ typeID: 1230, quantity: qty }]; a.minedM3 = qty * 0.1; break; }
  h.rows.set(CORP, row);
}

test("RV3 custody on the MOVE path: op ore before == after, nothing delivered or doubled", () => {
  const h = harness({ listSites: () => [rawSite(A1, 0), rawSite(A2, 50)] });
  assert.equal(order(h, A1).success, true);
  seedOre(h, 1000);
  h.src.listSites = () => [rawSite(A2, 50)];
  const r = expire(h, A1);
  assert.equal(r.data.movedTo, A2, JSON.stringify(r));
  assert.equal(total(savedOp(h).ore), 1000);
  assert.equal(h.drops.length, 0);
});

test("RV6 realistic custody: mined ore before expiry == ore delivered home after the no-site recall", () => {
  let mined = 0;
  const idle = { plan: (req) => ({ success: true, data: { windowMs: req.windowMs } }),
    commit: () => { mined += 500; return { success: true, data: { ore: [{ typeID: 1230, quantity: 500 }] } }; } };
  for (const mode of ["expire", "recall"]) {
    mined = 0;
    const h = harness({ listSites: () => [rawSite(A1, 0)], belts: [], idleMining: idle });
    assert.equal(order(h, A1).success, true);
    for (let i = 0; i < 6; i += 1) { h.advance(10 * 60 * 1000); h.ops.processDue(); }
    const before = savedOp(h);
    const att = Object.values(before.attendees).map((a) => `${a.state}:${total(a.ore)}`).join(",");
    h.src.listSites = () => [];
    const r = mode === "expire" ? expire(h, A1) : h.ops.recall({ ...request, opID: h.op.opID });
    for (let i = 0; i < 12; i += 1) { h.advance(10 * 60 * 1000); h.ops.processDue(); }
    const row = h.rows.get(CORP);
    const rep = (row.reports || []).find((x) => x.opID === h.op.opID);
    const live = row.ops[h.op.opID];
    const delivered = h.drops.reduce((sum, args) => sum + total(args[0].items), 0);
    assert.equal(r.success, true);
    assert.equal(live, undefined, "op closed");
    assert.equal(delivered, mined, `${mode}: delivered ${delivered} != mined ${mined}`);
    assert.equal(h.drops.length, 1, "delivered once");
  }
});

test("RV7 realistic custody on the MOVE path: mined at old + new site == delivered after recall, once", () => {
  let mined = 0;
  const idle = { plan: (req) => ({ success: true, data: { windowMs: req.windowMs } }),
    commit: () => { mined += 500; return { success: true, data: { ore: [{ typeID: 1230, quantity: 500 }] } }; } };
  const h = harness({ listSites: () => [rawSite(A1, 0), rawSite(A2, 50)], belts: [], idleMining: idle });
  assert.equal(order(h, A1).success, true);
  for (let i = 0; i < 6; i += 1) { h.advance(10 * 60 * 1000); h.ops.processDue(); }
  const minedAtOld = mined;
  h.src.listSites = () => [rawSite(A2, 50)];
  const r = expire(h, A1);
  assert.equal(r.data.movedTo, A2, JSON.stringify(r));
  for (let i = 0; i < 6; i += 1) { h.advance(10 * 60 * 1000); h.ops.processDue(); }
  assert.ok(mined > minedAtOld, "mining continued at the new site");
  assert.equal(h.ops.recall({ ...request, opID: h.op.opID }).success, true);
  for (let i = 0; i < 12; i += 1) { h.advance(10 * 60 * 1000); h.ops.processDue(); }
  const delivered = h.drops.reduce((sum, args) => sum + total(args[0].items), 0);
  assert.equal(delivered, mined);
  assert.equal(h.drops.length, 1);
  assert.equal(h.logs.filter((l) => l.includes("expired")).length, 1);
});
