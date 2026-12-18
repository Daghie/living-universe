"use strict";

require("./helpers/testEnv")();

// Item 23, the corp side. Squads (playerCorpOpSquads): a CALLED op's fleet is spawned with the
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

// ---- squads ----

function squadHarness({ idle = false, withPolicy = true, opClosed = false, hangar = { ready: true } } = {}) {
  const spawned = [];
  const returned = [];
  const credited = [];
  const entities = new Map([[BELT, { itemID: BELT, kind: "asteroidBelt", position: { x: 0, y: 0, z: 0 } }]]);
  const scene = { systemID: SYSTEM, sessions: new Map([[1, {}]]), dynamicEntities: entities, getEntityByID: (id) => entities.get(Number(id)) || null };
  let nextEntity = 9_000_001;
  const miningOps = {
    spawnManagedIndustrialMiningCrew(sceneArg, options) {
      spawned.push(options);
      const memberBindings = options.roster.map((member) => {
        const entityID = nextEntity++;
        entities.set(entityID, { itemID: entityID, kind: "ship", position: { x: 0, y: 0, z: 0 } });
        return { memberID: member.memberID, entityID, role: member.role };
      });
      return { success: true, data: { fleetRecord: { fleetID: 78 }, memberBindings } };
    },
    setManagedCrewShipOrders: () => ({ success: true, data: { entityIDs: [], skippedIDs: [] } }),
  };
  const miner = 2129000001;
  const hauler = 2129000002;
  const op = {
    opID: idle ? `${CORP}-idle-${SYSTEM}` : `${CORP}-1`,
    corporationID: CORP,
    status: "running",
    ...(idle ? { idle: true } : {}),
    staging: { solarSystemID: SYSTEM, beltID: BELT },
    squads: { miner: { squadID: "miner", order: { kind: "mine", beltID: BELT } }, hauler: { squadID: "hauler", order: { kind: "haul" } } },
    attendees: {
      [miner]: { characterID: miner, name: "Miner", shipTypeID: VENTURE, state: "staged", squadID: "miner" },
      [hauler]: { characterID: hauler, name: "Hauler", shipTypeID: BADGER, state: "staged", squadID: "hauler" },
    },
  };
  const doctrine = (doctrineID, shipTypeID, hullName, role) => ({ doctrineID, shipTypeID, hullName, role, modules: [], charges: [] });
  const asked = [];
  const squads = createOpSquads({
    ladders: {
      isAvailable: () => true,
      listHullDoctrines: () => [
        { doctrine: doctrine("venture_v1", VENTURE, "Venture", "miner"), careerRole: "miner" },
        { doctrine: doctrine("badger_v1", BADGER, "Badger", "hauler"), careerRole: "hauler" },
      ],
    },
    miningOps,
    getScene: (systemID) => (systemID === SYSTEM ? scene : null),
    registry: { registerRuntimeNpcRowSource: () => ({ success: true }) },
    physicalBudget: { reserve: () => ({ success: true }), release() {} },
    getCorporationRecord: () => ({ allianceID: 0, ceoID: CEO }),
    ...(withPolicy ? {
      foreignCans: {
        ownerOf: (entity, corporationID) => { asked.push({ itemID: entity.itemID, corporationID }); return entity.itemID === 7001 ? OWNER : 0; },
        isOre: (typeID) => typeID === VELDSPAR,
        returnOre: (characterID, lines) => { if (!hangar.ready) return { success: false, pending: true }; returned.push([characterID, JSON.parse(JSON.stringify(lines))]); return { success: true }; },
      },
    } : {}),
    ...(idle
      ? { idle: { enabled: () => true, listIdleOps: () => [JSON.parse(JSON.stringify(op))], creditOre: () => ({ success: true }) },
          ops: { listCalledOps: () => [], creditLiveOre: () => ({ success: true }), markLost: () => ({ success: true }) } }
      : { ops: { listCalledOps: () => [JSON.parse(JSON.stringify(op))],
          creditLiveOre: (corporationID, opID, byCharacter) => { credited.push({ corporationID, opID, byCharacter: JSON.parse(JSON.stringify(byCharacter)) }); return opClosed ? { success: false, errorMsg: "PLAYER_CORP_OP_NOT_FOUND" } : { success: true }; },
          markLost: () => ({ success: true }) } }),
    npc: { issueManualOrder() {} },
    log: { info() {}, warn() {}, error() {} },
    setRepeating: () => ({ fake: true }), clearRepeating() {}, now: () => 1_000_000,
  });
  return { squads, spawned, credited, asked, op, returned };
}

test("a called op's fleet is spawned with the foreign-can policy; the owner callback gets the op's corp", () => {
  const h = squadHarness();
  h.squads.wake(); h.squads.poll();
  assert.equal(h.spawned.length, 1);
  const options = h.spawned[0];
  assert.equal(typeof options.foreignCanOwner, "function");
  assert.equal(options.foreignCanOwner({ itemID: 7001 }), OWNER);
  assert.equal(options.foreignCanOwner({ itemID: 7002 }), 0);
  assert.deepEqual(h.asked.map((row) => row.corporationID), [CORP, CORP], "the op's own corporation is the membership test");
  assert.equal(options.foreignCanIsOre(VELDSPAR), true);
  assert.equal(options.foreignCanIsOre(34), false);
});

test("an idle squad's fleet never takes a member's own cans, and a wiring without the policy changes nothing", () => {
  const idle = squadHarness({ idle: true });
  idle.squads.wake(); idle.squads.poll();
  assert.equal(idle.spawned.length, 1);
  assert.equal(idle.spawned[0].foreignCanOwner, undefined);
  const bare = squadHarness({ withPolicy: false });
  bare.squads.wake(); bare.squads.poll();
  assert.equal(bare.spawned.length, 1);
  assert.equal(bare.spawned[0].foreignCanOwner, undefined);
});

test("a delivery that carries his can's ore credits his share to him as a contributor and the rest to the hauler", () => {
  const h = squadHarness();
  h.squads.wake(); h.squads.poll();
  const delivery = {
    sourceEntityID: 9_000_002, // the hauler's hull (second roster member)
    lines: [{ typeID: VELDSPAR, units: 1300 }],
    externalShares: [{ key: "foreign-can:78:7001:1:1", characterID: OWNER, corporationID: CORP, opID: h.op.opID, lines: [{ typeID: VELDSPAR, units: 1000 }] }],
  };
  assert.equal(h.spawned[0].onOreDelivered(delivery).success, true);
  h.squads.poll();
  const flushed = {};
  for (const entry of h.credited) Object.assign(flushed, entry.byCharacter);
  assert.deepEqual(flushed[OWNER], { ore: [{ typeID: VELDSPAR, quantity: 1000 }], contributor: true });
  assert.deepEqual(flushed[2129000002], { ore: [{ typeID: VELDSPAR, quantity: 300 }] }, "the hauler keeps only its own 300");
  const total = Object.values(flushed).reduce((sum, e) => sum + e.ore.reduce((s, l) => s + l.quantity, 0), 0);
  assert.equal(total, 1300, "ore in == ore credited");
});

test("a delivery without a member's ore is credited to the hauler exactly as before", () => {
  const h = squadHarness();
  h.squads.wake(); h.squads.poll();
  h.spawned[0].onOreDelivered({ sourceEntityID: 9_000_001, lines: [{ typeID: VELDSPAR, units: 77 }] });
  h.squads.poll();
  const flushed = {};
  for (const entry of h.credited) Object.assign(flushed, entry.byCharacter);
  assert.deepEqual(flushed[2129000001], { ore: [{ typeID: VELDSPAR, quantity: 77 }] });
  assert.equal(Object.keys(flushed).length, 1);
});

const closedDelivery = (h) => ({
  sourceEntityID: 9_000_002,
  lines: [{ typeID: VELDSPAR, units: 1300 }],
  externalShares: [{ key: "foreign-can:78:7001:1:1", characterID: OWNER, corporationID: CORP, opID: h.op.opID, lines: [{ typeID: VELDSPAR, units: 1000 }] }],
});

test("(closed) the op closed before the delivery's ore reached it: his ore goes to his hangar exactly once, the hauler's own ore is dropped as before", () => {
  const h = squadHarness({ opClosed: true });
  h.squads.wake(); h.squads.poll();
  h.spawned[0].onOreDelivered(closedDelivery(h));
  h.squads.poll(); h.squads.poll(); h.squads.poll();
  assert.deepEqual(h.returned, [[OWNER, [{ typeID: VELDSPAR, units: 1000 }]]], "returned once, all 1000");
});

test("(closed) a hangar that cannot take it yet keeps the ore queued and returns it later, still once", () => {
  const hangar = { ready: false };
  const h = squadHarness({ opClosed: true, hangar });
  h.squads.wake(); h.squads.poll();
  h.spawned[0].onOreDelivered(closedDelivery(h));
  h.squads.poll(); h.squads.poll();
  assert.deepEqual(h.returned, []);
  hangar.ready = true;
  h.squads.poll(); h.squads.poll(); h.squads.poll();
  assert.deepEqual(h.returned, [[OWNER, [{ typeID: VELDSPAR, units: 1000 }]]], "returned once when the hangar was ready");
});

// ---- ops ----

function opsHarness({ quote = false } = {}) {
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

test("(5) the op report lists the owner as a contributor with the exact quantity; the ore is the op's", () => {
  const h = opsHarness();
  const opID = runOp(h);
  const credited = h.ops.creditLiveOre(CORP, opID, {
    [OWNER]: { ore: [{ typeID: VELDSPAR, quantity: 1234 }], contributor: true },
  });
  assert.equal(credited.success, true);
  h.ops.creditLiveOre(CORP, opID, { [OWNER]: { ore: [{ typeID: VELDSPAR, quantity: 66 }], contributor: true } });
  const live = h.ops.getOp(CORP, opID);
  assert.equal(live.ore[VELDSPAR], 1300, "in the op's ore");
  assert.equal(live.attendees[OWNER], undefined, "he did not become an attendee");

  assert.equal(h.ops.recall({ ...request, opID }).success, true);
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  const report = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports.find((entry) => entry.opID === opID);
  assert.ok(report, "the op closed with a report");
  assert.deepEqual(report.contributors, [{
    characterID: OWNER, name: "Ownerman", ore: [{ typeID: VELDSPAR, quantity: 1300, name: "Veldspar" }], minedM3: 130, value: 26_000,
  }]);
  assert.equal(report.ore.find((entry) => entry.typeID === VELDSPAR).quantity, 1300, "the deposit carries it");
});

test("(5b) ore for a stranger who is neither an attendee nor flagged as a contributor is still dropped", () => {
  const h = opsHarness();
  const opID = runOp(h);
  h.ops.creditLiveOre(CORP, opID, { [STRANGER]: { ore: [{ typeID: VELDSPAR, quantity: 500 }] } });
  const live = h.ops.getOp(CORP, opID);
  assert.equal(live.ore[VELDSPAR] || 0, 0);
  assert.equal(live.contributors, undefined);
});

test("(F4) in a paid (ore-appraisal) op his ore is appraised with the credit: the gross matches the ore, his value is in the report", async () => {
  const h = opsHarness({ quote: true });
  const opID = runOp(h);
  assert.equal(h.ops.getOp(CORP, opID).oreAppraisalTerms, 1, "a paid op");
  const flush = { [OWNER]: { ore: [{ typeID: VELDSPAR, quantity: 1000 }], contributor: true } };
  const first = h.ops.creditLiveOre(CORP, opID, flush);
  assert.equal(first.success, false, "the quote is out: nothing credited without its appraisal");
  assert.equal(first.pending, true);
  assert.equal(h.ops.getOp(CORP, opID).ore[VELDSPAR] || 0, 0, "not in the op's ore yet");
  await new Promise((resolve) => setImmediate(resolve));
  const second = h.ops.creditLiveOre(CORP, opID, flush);
  assert.equal(second.success, true, JSON.stringify(second));
  const live = h.ops.getOp(CORP, opID);
  assert.equal(live.ore[VELDSPAR], 1000);
  assert.equal(live.oreAppraisal.byType[VELDSPAR].quantity, 1000, "the appraisal equals the ore (miningGrossCents)");
  assert.equal(live.oreAppraisal.totalCents, 1000 * 15 * 100);
  assert.equal(live.attendees[OWNER], undefined, "no attendee, so no member share: the pilot pool is the attendees' by time");
  assert.equal(h.ops.recall({ ...request, opID }).success, true);
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  const report = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports.find((entry) => entry.opID === opID);
  assert.equal(report.contributors[0].value, 15_000, "his ore's value is in the report");
  assert.equal(report.contributors[0].ore[0].quantity, 1000);
});
