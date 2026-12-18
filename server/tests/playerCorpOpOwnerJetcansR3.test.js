"use strict";

require("./helpers/testEnv")();

// Item 23 round 3 (R1-R4). Rows R1/R2 adopted from the Opus FINAL reviewer's repro (zzRvItem23Repro). Original header: the corp side. Squads (playerCorpOpSquads): a CALLED op's fleet is spawned with the
// foreign-can policy (never an idle squad's), and a delivery that carries his can's ore (externalShares)
// credits his share to him flagged as a contributor, the rest to the hauler, and the flush carries the flag. Ops (playerCorpOps): the
// flagged ore of a non-attendee is the op's ore and the report lists the pilot as a contributor with
// the exact quantity; an unflagged stranger's ore is still dropped.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createOpSquads } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOpSquads"));
const { createOps, UNDOCK_MS, JUMP_MS, WARP_MS } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));

const CORP = 98000001;
const CEO = 140000001;
const OWNER = 140000501; // a real pilot of the corp, not an attendee
const STRANGER = 140000502;
const SYSTEM = 30000144;
const HOME = 30000142;
const BELT = 40009001;
const VENTURE = 32880;
const BADGER = 648;
const VELDSPAR = 1230;

// ---- ops ----

function opsHarness({ quote = false, squads = null } = {}) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const memberRows = new Map();
  const addMember = (characterID, careerRole, typeID) => memberRows.set(characterID, {
    characterID, corporationID: CORP, careerRole, state: "active", homeSystemID: HOME, homeStationID: 60003760,
    activeHullID: `${characterID}-1`, hangar: [{ hullID: `${characterID}-1`, typeID, name: "Venture" }],
    pilot: { characterName: `Member ${characterID}` },
  });
  addMember(2129000001, "miner", VENTURE);
  addMember(2129000002, "miner", VENTURE);
  const store = {
    getOps: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveOps: (row) => { rows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
  };
  const ladder = { miner: [{ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [] }] };
  const ladders = { getLadder: (role) => ladder[role] || [], listCareers: () => Object.keys(ladder) };
  const members = {
    listMembers: () => [...memberRows.values()],
    isMember: (corporationID, characterID) => memberRows.has(Number(characterID)),
    getMemberActor: () => ({ pilotSkills: [] }),
    publishMember: () => {},
  };
  const simulation = { beginOp: () => ({ success: true }), endOp: () => ({ success: true }) };
  const deposits = [];
  const home = { dropToHangar: (request) => { deposits.push(request); return { success: true, data: { officeID: 284, flagID: 115 } }; }, releaseReceipt() {} };
  const idleMining = {
    plan: (request) => ({ success: true, data: { systemID: request.homeSystemID, beltID: request.preferBeltID, allocations: [{ entityID: 1 }], windowMs: request.windowMs } }),
    commit: (pending) => ({ success: true, data: { ore: [{ typeID: VELDSPAR, quantity: Math.round(pending.windowMs / 1000) }] } }),
  };
  const ops = createOps({
    store, members, ladders,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue, simulation, home, idleMining,
    neighbours: (systemID) => (systemID === SYSTEM ? [30000143] : systemID === 30000143 ? [SYSTEM, HOME] : [30000143]),
    belts: (systemID) => (systemID === SYSTEM ? [{ itemID: BELT }] : []),
    typeVolume: () => 0.1,
    typeName: (typeID) => (typeID === VELDSPAR ? "Veldspar" : null),
    characterName: (characterID) => (characterID === OWNER ? "Ownerman" : null),
    oreValue: () => 20,
    ...(quote ? { quoteAcceptedMiningOre: async (op, lines) => lines.map((line) => ({ typeID: line.typeID, quantity: line.quantity, unitPrice: 15, source: "bid" })) } : {}),
    ...(squads ? { squads } : {}),
    now: () => nowMs, setTimer: () => null, clearTimer: () => {},
  });
  return { ops, deposits, advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); }, rows };
}
const request = { corporationID: CORP, requestedByCharacterID: CEO };

function runOp(h) {
  const op = h.ops.create({ ...request, stagingSystemID: SYSTEM }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "running");
  return op.opID;
}



const tick = () => new Promise((resolve) => setImmediate(resolve));
const asReport = (h, opID) => h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports.find((entry) => entry.opID === opID);

// R1: his ore still in a hauler's hold at recall reaches the op through the stand-down; in a paid op
// it must be appraised first, or the payment never plans and the op never closes.
test("R1 paid op recall WITHOUT his ore still closes (control)", async () => {
  const squads = { standDown: () => ({ success: true, data: { byCharacter: {} } }), isLive: () => false, describe: () => ({ live: false }), holds: () => [] };
  const h = opsHarness({ quote: true, squads });
  const opID = runOp(h);
  assert.equal(h.ops.recall({ ...request, opID }).success, true);
  for (let i = 0; i < 6; i++) { h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS); await tick(); }
  assert.ok(asReport(h, opID), "the op closed with a report");
});

test("R1 paid op recall, his ore in a hold at stand-down: appraised, op closes and pays, his ore counted once", async () => {
  const standDownData = { [OWNER]: { ore: [{ typeID: VELDSPAR, quantity: 700 }], contributor: true } };
  const squads = { standDown: () => ({ success: true, data: { byCharacter: standDownData } }), isLive: () => false, describe: () => ({ live: false }), holds: () => [] };
  const h = opsHarness({ quote: true, squads });
  const opID = runOp(h);
  assert.equal(h.ops.recall({ ...request, opID }).success, true);
  for (let i = 0; i < 8; i++) { h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS); await tick(); }
  const report = asReport(h, opID);
  assert.ok(report, "the op closed with a report");
  assert.equal(report.contributors.length, 1, "listed once");
  assert.equal(report.contributors[0].ore[0].quantity, 700, "exactly 700");
  assert.equal(report.contributors[0].value, 10_500, "appraised at the quote (700 x 15)");
});

// R2: a contributor batch that grows while its quote is out must still be credited (single quote slot).
test("R2 paid op: his batch grows between two flushes -> the grown batch is credited, once", async () => {
  const h = opsHarness({ quote: true });
  const opID = runOp(h);
  const a = h.ops.creditLiveOre(CORP, opID, { [OWNER]: { ore: [{ typeID: VELDSPAR, quantity: 1000 }], contributor: true } });
  assert.equal(a.pending, true);
  await tick();
  const outcomes = [];
  for (let i = 0; i < 5; i++) {
    const b = h.ops.creditLiveOre(CORP, opID, { [OWNER]: { ore: [{ typeID: VELDSPAR, quantity: 1500 }], contributor: true } });
    outcomes.push(b.success === true ? "ok" : (b.errorMsg || "fail"));
    if (b.success === true) break;
    h.advance(60_000); await tick();
  }
  assert.ok(outcomes.includes("ok"), `the grown batch is credited within 5 flushes: ${outcomes}`);
  assert.equal(outcomes.filter((o) => o === "ok").length, 1, "credited once");
  assert.equal(h.ops.getOp(CORP, opID).contributors[OWNER].ore[VELDSPAR], 1500);
});

// R4 (squads): his ore of a delivery is credited by receipt key and the custody receipt closed only after it.
function squadsForDelivery({ credit, returnOre } = {}) {
  const calls = [];
  const entities = new Map([[BELT, { itemID: BELT, kind: "asteroidBelt", position: { x: 0, y: 0, z: 0 } }]]);
  const scene = { systemID: SYSTEM, sessions: new Map([[1, {}]]), dynamicEntities: entities, getEntityByID: (id) => entities.get(Number(id)) || null };
  let next = 9_000_001;
  const spawned = [];
  const miningOps = {
    spawnManagedIndustrialMiningCrew(sceneArg, options) {
      spawned.push(options);
      return { success: true, data: { fleetRecord: { fleetID: 78 }, memberBindings: options.roster.map((m) => { const entityID = next++; entities.set(entityID, { itemID: entityID, kind: "ship", position: { x: 0, y: 0, z: 0 } }); return { memberID: m.memberID, entityID, role: m.role }; }) } };
    },
    setManagedCrewShipOrders: () => ({ success: true, data: { entityIDs: [], skippedIDs: [] } }),
  };
  const op = { opID: `${CORP}-1`, corporationID: CORP, status: "running", staging: { solarSystemID: SYSTEM, beltID: BELT },
    squads: { miner: { squadID: "miner", order: { kind: "mine", beltID: BELT } }, hauler: { squadID: "hauler", order: { kind: "haul" } } },
    attendees: { 2129000001: { characterID: 2129000001, name: "M", shipTypeID: VENTURE, state: "staged", squadID: "miner" }, 2129000002: { characterID: 2129000002, name: "H", shipTypeID: BADGER, state: "staged", squadID: "hauler" } } };
  const d = (doctrineID, shipTypeID, hullName, role) => ({ doctrineID, shipTypeID, hullName, role, modules: [], charges: [] });
  const squads = createOpSquads({
    ladders: { isAvailable: () => true, listHullDoctrines: () => [{ doctrine: d("v", VENTURE, "Venture", "miner"), careerRole: "miner" }, { doctrine: d("b", BADGER, "Badger", "hauler"), careerRole: "hauler" }] },
    miningOps, getScene: (id) => (id === SYSTEM ? scene : null), registry: { registerRuntimeNpcRowSource: () => ({ success: true }) },
    physicalBudget: { reserve: () => ({ success: true }), release() {} }, getCorporationRecord: () => ({ allianceID: 0, ceoID: CEO }),
    foreignCans: { ownerOf: () => 0, isOre: () => true,
      returnOre: (id, lines, key) => { calls.push(["return", id, key]); return returnOre ? returnOre() : { success: true }; },
      closeReceipt: (key) => { calls.push(["close", key]); return true; } },
    ops: { listCalledOps: () => [JSON.parse(JSON.stringify(op))], creditLiveOre: (c, o, by) => { calls.push(["live", JSON.stringify(by)]); return { success: true }; },
      creditContributorReceipt: (r) => { calls.push(["credit", r.key, JSON.stringify(r.lines)]); return credit ? credit() : { success: true }; }, markLost: () => ({ success: true }) },
    npc: { issueManualOrder() {} }, log: { info() {}, warn() {}, error() {} }, setRepeating: () => ({ fake: true }), clearRepeating() {}, now: () => 1_000_000,
  });
  squads.wake(); squads.poll();
  return { squads, spawned, calls, op };
}
const share = (op) => ({ key: "foreign-can:78:7001:1:1", characterID: OWNER, corporationID: CORP, opID: op.opID, lines: [{ typeID: VELDSPAR, units: 1000 }] });

test("R4 his ore of a delivery is credited by receipt key (not through the in-memory map), the receipt closes only after the credit", () => {
  const h = squadsForDelivery();
  h.spawned[0].onOreDelivered({ sourceEntityID: 9_000_002, lines: [{ typeID: VELDSPAR, units: 1300 }], externalShares: [share(h.op)] });
  h.squads.poll(); h.squads.poll();
  const names = h.calls.map((c) => c[0] + (c[1] ? ":" + c[1] : ""));
  assert.deepEqual(names.filter((n) => n.startsWith("credit") || n.startsWith("close")), ["credit:foreign-can:78:7001:1:1", "close:foreign-can:78:7001:1:1"]);
  const live = h.calls.filter((c) => c[0] === "live").map((c) => JSON.parse(c[1]));
  assert.equal(live.some((by) => by[OWNER]), false, "nothing of his is left in the in-memory map to be lost in a crash");
  assert.equal(live.reduce((s, by) => s + Object.values(by).reduce((t, e) => t + e.ore.reduce((u, l) => u + l.quantity, 0), 0), 0), 300, "the hauler's own 300");
});

test("R4 a pending credit leaves the receipt OPEN (never closed, never in memory only); op gone returns it to his hangar keyed by the receipt, then closes", () => {
  const pending = squadsForDelivery({ credit: () => ({ success: false, pending: true, errorMsg: "PLAYER_CORP_ORE_APPRAISAL_PENDING" }) });
  pending.spawned[0].onOreDelivered({ sourceEntityID: 9_000_002, lines: [{ typeID: VELDSPAR, units: 1300 }], externalShares: [share(pending.op)] });
  pending.squads.poll();
  assert.equal(pending.calls.some((c) => c[0] === "close"), false);
  const gone = squadsForDelivery({ credit: () => ({ success: false, terminal: true, errorMsg: "PLAYER_CORP_OP_NOT_FOUND" }) });
  gone.spawned[0].onOreDelivered({ sourceEntityID: 9_000_002, lines: [{ typeID: VELDSPAR, units: 1300 }], externalShares: [share(gone.op)] });
  assert.deepEqual(gone.calls.filter((c) => c[0] === "return" || c[0] === "close"), [["return", OWNER, "foreign-can:78:7001:1:1"], ["close", "foreign-can:78:7001:1:1"]]);
  const notReady = squadsForDelivery({ credit: () => ({ success: false, terminal: true, errorMsg: "PLAYER_CORP_OP_NOT_FOUND" }), returnOre: () => ({ success: false, pending: true }) });
  notReady.spawned[0].onOreDelivered({ sourceEntityID: 9_000_002, lines: [{ typeID: VELDSPAR, units: 1300 }], externalShares: [share(notReady.op)] });
  assert.equal(notReady.calls.some((c) => c[0] === "close"), false, "a hangar that is not ready keeps the receipt open");
});

// R4 (ops): the keyed credit is idempotent, so a crash after it and before the close re-credits nothing.
test("R4 creditContributorReceipt twice (crash before the close) credits once", async () => {
  const h = opsHarness({});
  const opID = runOp(h);
  const receipt = { key: "foreign-can:78:7001:1:1", characterID: OWNER, corporationID: CORP, opID, lines: [{ typeID: VELDSPAR, units: 1000 }] };
  assert.equal(h.ops.creditContributorReceipt(receipt).success, true);
  assert.equal(h.ops.creditContributorReceipt(receipt).success, true);
  assert.equal(h.ops.getOp(CORP, opID).contributors[OWNER].ore[VELDSPAR], 1000);
});
