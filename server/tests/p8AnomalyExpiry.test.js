"use strict";

require("./helpers/testEnv")();

// P8 (owner playtest 17 Dec): an op's ore anomaly expired and its squad respawned at the dead anchor, where
// nobody could find it. The squad now moves to another live site of the same system (nearest first), or the op
// returns home and settles when none is left. The expired site is never stood on.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createOps } = require("../src/_secondary/playerCorporations/playerCorpOps");
const { createOpSquads } = require("../src/_secondary/playerCorporations/playerCorpOpSquads");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CORP = 98000001;
const CEO = 140000001;
const SYSTEM = 30000144;
const HOME_STATION = 60003760;
const VENTURE = 32880;
const A1 = 700001;
const A2 = 700002;
const A3 = 700003;
const BELT = 40009001;
const request = { corporationID: CORP, requestedByCharacterID: CEO };
const at = (x) => ({ x, y: 0, z: 0 });
const site = (id, x) => ({ siteID: id, site: { anchor: { itemID: id, itemName: `Ore ${id}`, position: at(x) } } });

function harness({ anomalies, belts = [{ itemID: BELT, itemName: "Belt" }] }) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const table = { list: anomalies };
  const logs = [];
  const memberRows = new Map([[2129000001, { characterID: 2129000001, corporationID: CORP, careerRole: "miner", state: "active", homeSystemID: SYSTEM,
    homeStationID: HOME_STATION, activeHullID: "h1", hangar: [{ hullID: "h1", typeID: VENTURE, name: "Venture" }], pilot: { characterName: "M" } }]]);
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const store = { getOps: (id) => (rows.has(id) ? clone(rows.get(id)) : null), saveOps: (row) => { rows.set(row.corporationID, clone(row)); return { success: true }; },
    listOps: () => [...rows.values()].map(clone), getMember: (id) => memberRows.get(id) || null };
  const ops = createOps({
    store,
    members: { listMembers: () => [...memberRows.values()], getMember: (id) => memberRows.get(id) || null, isMember: (c, id) => memberRows.has(Number(id)),
      getMemberActor: () => ({ pilotSkills: [] }), publishMember: () => {} },
    ladders: { getLadder: () => [{ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [] }], listCareers: () => ["miner"] },
    simulation: { beginOp: () => ({ success: true }), endOp: () => ({ success: true }) },
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    home: { dropToHangar: () => ({ success: true, data: { officeID: 1, flagID: 1 } }), releaseReceipt: () => {} },
    idleMining: { plan: () => ({ success: false }), commit: () => ({ success: true, data: { ore: [] } }) },
    neighbours: () => [], belts: () => belts, systemName: (id) => `Sys${id}`, typeName: () => null,
    oreAnomalies: { list: () => table.list(), seed: () => true },
    typeVolume: () => 0.1, oreValue: () => 20, log: { info: (line) => logs.push(line), warn: (line) => logs.push(line), error() {} },
    now: () => nowMs, setTimer: () => null, clearTimer: () => {},
  });
  const op = ops.create({ ...request, stagingSystemID: SYSTEM, waitAtHome: true }).data.op;
  assert.equal(ops.callOp({ ...request, opID: op.opID }).success, true);
  const state = () => ops.describe({ corporationID: CORP, characterID: CEO }).data.ops.find((entry) => entry.opID === op.opID);
  return { ops, op, table, logs, state, store, rows };
}
const order = (h, beltID) => h.ops.orderSquad({ ...request, opID: h.op.opID, squadID: "miner", order: "mine", beltID });
const expire = (h, beltID, position = null) => h.ops.siteExpired({ corporationID: CORP, opID: h.op.opID, beltID, ...(position ? { position } : {}) });
const savedBelt = (h) => h.rows.get(CORP).ops[h.op.opID].staging.beltID;

test("P8 an expired anomaly moves the squad to the NEAREST other site of the system, logged once", () => {
  const h = harness({ anomalies: () => [site(A1, 0), site(A2, 9000), site(A3, 100)] });
  assert.equal(order(h, A1).success, true);
  assert.equal(savedBelt(h), A1);
  h.table.list = () => [site(A2, 9000), site(A3, 100)];
  const moved = expire(h, A1, at(0));
  assert.equal(moved.success, true, moved.errorMsg);
  assert.equal(moved.data.movedTo, A3, "A3 is 100 from the dead site, A2 is 9000");
  assert.equal(savedBelt(h), A3, "the op's staging belt changed");
  assert.equal(h.rows.get(CORP).ops[h.op.opID].squads.miner.order.beltID, A3, "and the squad's order");
  assert.equal(h.logs.filter((line) => line.includes(`ore site ${A1} expired: squad moved to anomaly ${A3}`)).length, 1);
  assert.deepEqual(expire(h, A1, at(0)).data, { expired: false }, "once moved, a second report changes nothing");
  assert.equal(h.logs.filter((line) => line.includes("expired")).length, 1);
});

test("P8 a live site is never reported expired; an unreadable anomaly list is not 'expired' either", () => {
  const h = harness({ anomalies: () => [site(A1, 0), site(A2, 5)] });
  order(h, A1);
  assert.deepEqual(expire(h, A1).data, { expired: false });
  assert.equal(savedBelt(h), A1);
  h.table.list = () => { throw new Error("unreadable"); };
  assert.deepEqual(expire(h, A1).data, { expired: false });
  assert.equal(savedBelt(h), A1);
});

test("P8 a belt order is never expired by the anomaly list", () => {
  const h = harness({ anomalies: () => [] });
  order(h, BELT);
  assert.deepEqual(expire(h, BELT).data, { expired: false });
});

test("P8 only the system's own sites count; with none left the op returns home (settles through recall)", () => {
  const h = harness({ anomalies: () => [site(A1, 0)], belts: [] });
  assert.equal(order(h, A1).success, true);
  h.table.list = () => [];
  const home = expire(h, A1);
  assert.equal(home.success, true, home.errorMsg);
  assert.equal(home.data.returning, true);
  const after = h.rows.get(CORP).ops[h.op.opID];
  assert.ok(!after || (after.status !== "running" && after.status !== "rallying"), "the op is on its way home or closed");
  assert.equal(h.logs.filter((line) => line.includes("no other site in the system, returning home")).length, 1);
});

test("P8 a belt of the system is the fallback when no anomaly is left", () => {
  const h = harness({ anomalies: () => [site(A1, 0)] });
  order(h, A1);
  h.table.list = () => [];
  assert.equal(expire(h, A1).data.movedTo, BELT);
});

function squadWorld(verdict) {
  const entities = new Map([[A1, { itemID: A1, kind: "anomaly", position: at(7) }]]);
  const scene = { systemID: SYSTEM, sessions: new Map([[1, {}]]), dynamicEntities: entities, getEntityByID: (id) => entities.get(Number(id)) || null };
  const spawns = [];
  const asked = [];
  const op = { opID: `${CORP}-1`, corporationID: CORP, status: "running", staging: { solarSystemID: SYSTEM, beltID: A1 },
    squads: { miner: { squadID: "miner", order: { kind: "mine", beltID: A1 } } },
    attendees: { 2129000001: { characterID: 2129000001, name: "Miner", shipTypeID: VENTURE, state: "staged", squadID: "miner" } } };
  const squads = createOpSquads({
    ladders: { isAvailable: () => true, listHullDoctrines: () => [{ doctrine: { doctrineID: "v", shipTypeID: VENTURE, hullName: "Venture", role: "miner", modules: [], charges: [] }, careerRole: "miner" }] },
    miningOps: { spawnManagedIndustrialMiningCrew: (_scene, options) => { spawns.push(options); return { success: true, data: { fleetRecord: { fleetID: 5 }, memberBindings: options.roster.map((member) => ({ memberID: member.memberID, entityID: 9_000_001, role: member.role })) } }; } },
    getScene: (systemID) => (systemID === SYSTEM ? scene : null),
    registry: { registerRuntimeNpcRowSource: () => ({ success: true }) },
    oreSite: { materialize: () => true },
    getCorporationRecord: () => ({ allianceID: 0, ceoID: CEO }),
    setRepeating: () => ({ fake: true }), clearRepeating: () => {}, now: () => 1_000_000,
  });
  squads.attach({ listCalledOps: () => [JSON.parse(JSON.stringify(op))], creditLiveOre: () => ({ success: true }), markLost: () => ({ success: true }),
    siteExpired: (req) => { asked.push(req); return verdict; } });
  squads.poll();
  return { spawns, asked };
}

test("P8 squad poll: an expired order never spawns at the dead anchor and hands its position to the op", () => {
  const w = squadWorld({ success: true, data: { expired: true, movedTo: A2 } });
  assert.equal(w.spawns.length, 0, "expired: nobody is put on the dead anchor");
  assert.equal(w.asked[0].beltID, A1);
  assert.deepEqual(w.asked[0].position, at(7), "the dead site's position steers the nearest pick");
});

test("P8 squad poll: a refused move waits (no spawn at the dead anchor); a live site still spawns", () => {
  assert.equal(squadWorld({ success: false, errorMsg: "PLAYER_CORP_MINING_CYCLE_PENDING" }).spawns.length, 0);
  const live = squadWorld({ success: true, data: { expired: false } });
  assert.equal(live.spawns.length, 1);
  assert.equal(live.spawns[0].targetShipID, A1);
});
